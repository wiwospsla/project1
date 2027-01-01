import crypto from 'node:crypto';
import {uploadAsset} from './asset_routes.mjs';
import {editBoard, makeBoard, validateTimeline} from '../../core/direction.mjs';
import {checkTurn, persistReceipt} from './turn_receipts.mjs';
import {evaluateModuleGate} from '../../core/module_runtime.mjs';

// Two storage shapes live here. `director_boards[preset]` is the legacy per-preset draft that
// keeps its original GET/POST contract. Independent works are keyed by a server generated UUID:
// `director_work_index` holds metadata only (scope, title, rev, asset refs) so the catalog never
// scans board bodies, and `director_work_<workId>` holds `{board, text}` only. Ownership: this
// module is the single writer of both keys. Unknown scope or rev is refused, never downgraded to
// a legacy write. See docs/P1_ARCHITECTURE.md (演出) and docs/P1_MIGRATION.md (作品与修订).
const INDEX_KEY = 'director_work_index';
const workKey = workId => `director_work_${workId}`;
const DEFAULT_TITLE = '未命名作品';
const MAX_TITLE = 120;
const MAX_TEXT = 100000;
const MAX_SHOTS = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Query strings are read from request.url because the server hands routes the raw request.
function searchParams(request) {
  try {
    return new URL(String(request?.url ?? ''), 'http://127.0.0.1').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function currentPreset(ctx) {
  return ctx.getKv('rp_mainline_state')?.preset || 'windblume';
}

// rp_projects_index.activeId is the current selection; a window holds only the choice.
function activeProjectId(ctx) {
  const id = ctx.getKv('rp_projects_index')?.activeId;
  return typeof id === 'string' && id ? id : 'default';
}

function readIndex(ctx) {
  const index = ctx.getKv(INDEX_KEY, null);
  return isRecord(index) ? index : {};
}

function commit(ctx, write) {
  return typeof ctx.transaction === 'function' ? ctx.transaction(write) : write();
}

function scopeMismatch(body, preset, projectId) {
  return body.projectId !== projectId || body.preset !== preset;
}

function readTitle(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') return null;
  return value.trim().slice(0, MAX_TITLE) || fallback;
}

function readSnapshot(board, text) {
  if (isRecord(board) && board.timeline !== undefined) {
    const check = validateTimeline(board.timeline, Array.isArray(board.shots) ? board.shots : []);
    if (!check.ok) return null;
  }
  const result = editBoard(board, {type: 'replay'});
  if (!result.ok || typeof text !== 'string' || text.length > MAX_TEXT) return null;
  if (result.board.shots.length > MAX_SHOTS) return null;
  return {board: result.board, text};
}

// Single-owner helper for Module 09+10 asset adoption into an independent director work.
// Checks scope, rev, stable shotId/clipId, lock state, and writes board + index + receipt in one transaction.
export function inspectWorkTarget(ctx, { workId, preset, projectId, shotId = null, clipId = null }) {
  const found = findWork(ctx, workId, preset, projectId);
  if (!found.ok) {
    return {
      exists: false, workExists: false, shotExists: false, clipExists: false,
      locked: false, code: found.code, status: found.status,
    };
  }
  const board = found.work.board;
  const shots = Array.isArray(board?.shots) ? board.shots : [];
  const shot = shotId ? shots.find(s => s && s.id === shotId) : null;
  const tracks = Array.isArray(board?.timeline?.tracks) ? board.timeline.tracks : [];
  const clips = Array.isArray(board?.timeline?.clips) ? board.timeline.clips : [];
  let clip = null;
  let clipTrack = null;
  if (clipId) {
    clip = clips.find(c => c && c.id === clipId) || null;
    if (clip) clipTrack = tracks.find(t => t && t.id === clip.trackId) || null;
  }
  return {
    exists: true,
    workExists: true,
    workId: found.workId,
    title: found.entry.title || DEFAULT_TITLE,
    workRev: found.entry.rev,
    shotExists: shotId ? Boolean(shot) : true,
    clipExists: clipId ? Boolean(clip) : true,
    shot,
    clip,
    clipTrack,
    shotGeneration: shot ? (shot.generation ?? `${shot.createdAt ?? ''}`) : null,
    locked: Boolean(shot?.locked || clip?.locked || clipTrack?.locked),
    projectId,
    preset,
  };
}

export function adoptAssetIntoWork(ctx, {
  workId, preset, projectId, expectedRev, shotId = null, clipId = null,
  field = 'sceneId', assetUrl, commandId, epoch, requestFingerprintPayload = null,
}) {
  if (!['actorId', 'sceneId', 'bgmId'].includes(field)) {
    return { ok: false, status: 400, code: 'INVALID_TARGET_FIELD' };
  }
  if (typeof assetUrl !== 'string' || !assetUrl.startsWith('/assets/')) {
    return { ok: false, status: 400, code: 'INVALID_ASSET_URL' };
  }
  if (typeof commandId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(commandId)) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND_ID' };
  }
  if (typeof epoch !== 'string' || !epoch.trim()) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND' };
  }
  const found = findWork(ctx, workId, preset, projectId);
  if (!found.ok) return { ok: false, status: found.status, code: found.code };

  const cmdPayload = requestFingerprintPayload && typeof requestFingerprintPayload === 'object'
    ? { ...requestFingerprintPayload, commandId, projectId, epoch }
    : { op: 'adopt_work_asset', workId, shotId, clipId, field, assetUrl, expectedRev, commandId, projectId, epoch };
  const command = checkTurn(ctx, projectId, cmdPayload, 'turn-receipt-v1');
  if (command?.error) {
    return { ok: false, status: command.error === 'INVALID_COMMAND_ID' ? 400 : 409, code: command.error };
  }
  if (command?.prior) {
    const saved = ctx.getKv(JSON.stringify(['turn-receipt-v1', projectId, command.prior.commandId]), null);
    const resp = saved?.response && typeof saved.response === 'object' ? saved.response : {};
    return {
      ok: true, status: 200, replayed: true, receipt: command.prior, workId,
      rev: resp.rev ?? command.prior.turn, assetUrl: resp.assetUrl ?? assetUrl, ...resp,
    };
  }

  if (found.entry.rev !== expectedRev) return { ok: false, status: 409, code: 'STALE_BOARD', currentRev: found.entry.rev };

  const targetInfo = inspectWorkTarget(ctx, { workId, preset, projectId, shotId, clipId });
  if (shotId && !targetInfo.shotExists) return { ok: false, status: 404, code: 'TARGET_SHOT_DELETED' };
  if (clipId && !targetInfo.clipExists) return { ok: false, status: 404, code: 'TARGET_CLIP_DELETED' };
  if (targetInfo.locked) return { ok: false, status: 409, code: 'TARGET_LOCKED' };

  let nextBoard = found.work.board;
  if (shotId) {
    const edited = editBoard(nextBoard, { type: 'patch', id: shotId, patch: { [field]: assetUrl } });
    if (!edited.ok) return { ok: false, status: 409, code: edited.code || 'SHOT_PATCH_FAILED' };
    nextBoard = edited.board;
  }
  if (clipId && Array.isArray(nextBoard?.timeline?.clips)) {
    const nextClips = nextBoard.timeline.clips.map(c => c && c.id === clipId ? { ...c, assetRef: assetUrl } : c);
    nextBoard = { ...nextBoard, timeline: { ...nextBoard.timeline, clips: nextClips } };
  }
  const snapshot = readSnapshot(nextBoard, found.work.text);
  if (!snapshot) return { ok: false, status: 400, code: 'INVALID_BOARD' };

  const savedWork = {
    board: snapshot.board,
    text: snapshot.text,
    ...(found.work.sourceRef ? { sourceRef: found.work.sourceRef } : {}),
    ...(found.work.sourceSnapshot ? { sourceSnapshot: found.work.sourceSnapshot } : {}),
    ...(found.work.storyDraftProvenance ? { storyDraftProvenance: found.work.storyDraftProvenance } : {}),
  };
  const refs = mergeAssetRefs(found.entry.assetRefs, [assetUrl, ...collectAssetRefs(snapshot.board, snapshot.text)]);
  const nextEntry = { ...found.entry, rev: found.entry.rev + 1, assetRefs: refs, updatedAt: Date.now() };
  const payload = workPayload(preset, projectId, found.workId, nextEntry, savedWork);
  let receipt;
  commit(ctx, () => {
    ctx.setKv(workKey(found.workId), savedWork);
    ctx.setKv(INDEX_KEY, { ...readIndex(ctx), [found.workId]: nextEntry });
    if (command?.key) receipt = persistReceipt(ctx, command, nextEntry.rev, { response: { workId, rev: nextEntry.rev, assetUrl } });
  });
  return { ok: true, status: 200, replayed: false, ...payload, assetUrl, receipt };
}

function assetUrlsIn(value, into) {
  if (typeof value === 'string') {
    if (value.startsWith('/assets/')) into.add(value.replace(/[?#].*$/, ''));
    return;
  }
  if (value && typeof value === 'object') for (const item of Object.values(value)) assetUrlsIn(item, into);
}

// Asset references keep previews alive: audited by /api/assets/audit, never silently dropped.
function collectAssetRefs(board, text) {
  const urls = new Set();
  assetUrlsIn(board, urls);
  if (typeof text === 'string') {
    for (const match of text.matchAll(/\/assets\/[A-Za-z0-9._-]+/g)) urls.add(match[0]);
  }
  return [...urls].sort();
}

// Shots keep pointing at earlier pictures while a browser draft still holds them: union, never drop.
function mergeAssetRefs(prior, next) {
  const urls = new Set(Array.isArray(prior) ? prior.filter(url => typeof url === 'string') : []);
  for (const url of next) urls.add(url);
  return [...urls].sort();
}

// Missing and foreign identities answer the same way, so the reply never confirms another project.
function findWork(ctx, rawWorkId, preset, projectId) {
  const workId = typeof rawWorkId === 'string' ? rawWorkId : '';
  if (!UUID.test(workId)) return {ok: false, status: 404, code: 'WORK_NOT_FOUND'};
  const index = readIndex(ctx);
  if (!Object.hasOwn(index, workId)) return {ok: false, status: 404, code: 'WORK_NOT_FOUND'};
  const entry = index[workId];
  if (!isRecord(entry) || entry.projectId !== projectId || entry.preset !== preset) {
    return {ok: false, status: 409, code: 'WORK_SCOPE_MISMATCH'};
  }
  if (!Number.isSafeInteger(entry.rev) || entry.rev < 0) return {ok: false, status: 404, code: 'WORK_NOT_FOUND'};
  const work = ctx.getKv(workKey(workId), null);
  if (!isRecord(work)) return {ok: false, status: 404, code: 'WORK_NOT_FOUND'};
  return {ok: true, index, workId, entry, work};
}

function workPayload(preset, projectId, workId, entry, work) {
  const payload = {
    ok: true, preset, projectId, workId,
    title: typeof entry.title === 'string' ? entry.title : DEFAULT_TITLE,
    board: work.board ?? null,
    text: typeof work.text === 'string' ? work.text : '',
    rev: entry.rev,
  };
  if (work.sourceRef) payload.sourceRef = work.sourceRef;
  if (work.sourceSnapshot) payload.sourceSnapshot = work.sourceSnapshot;
  if (work.storyDraftProvenance) payload.storyDraftProvenance = work.storyDraftProvenance;
  return payload;
}

const FORBIDDEN_CLIENT_SOURCE_FIELDS = ['publicText', 'visibility', 'sourceSnapshot', 'sourceRef', 'approvedText'];

function findGameletEvent(ctx, eventId, version, preset) {
  const studio = ctx.getKv('unified_studio_state', null);
  if (!studio || typeof studio !== 'object') return null;
  const fromList = Array.isArray(studio.gameletEvents)
    ? studio.gameletEvents.find(e => e && e.id === eventId && e.version === version)
    : null;
  let ev = fromList || null;
  if (!ev && studio.actors && typeof studio.actors === 'object') {
    for (const actor of Object.values(studio.actors)) {
      const list = Array.isArray(actor?.life?.gameletResult)
        ? actor.life.gameletResult
        : (actor?.life?.gameletResult ? [actor.life.gameletResult] : []);
      const hit = list.find(e => e && e.id === eventId && e.version === version);
      if (hit) {
        ev = hit;
        break;
      }
    }
  }
  if (!ev) return { ok: false, status: 404, code: 'SOURCE_EVENT_NOT_FOUND' };
  if (ev.preset !== preset) return { ok: false, status: 409, code: 'SOURCE_SCOPE_MISMATCH' };
  const publicText = typeof ev.publicText === 'string' && ev.publicText.trim() ? ev.publicText.trim() : '';
  const hasSecretField = (text) => {
    if (typeof text !== 'string' || !text) return false;
    return studio.actors && Object.values(studio.actors).some(a =>
      a?.beliefs?.disclosure?.some(r => r && r.scope !== 'public' && r.text && text.includes(r.text))
    );
  };
  if (publicText && hasSecretField(publicText)) {
    return { ok: false, status: 403, code: 'SOURCE_CONTAINS_SECRET' };
  }
  if (ev.visibility !== 'public') return { ok: false, status: 403, code: 'SOURCE_NOT_PUBLIC' };
  const scene = studio.scenes?.[ev.sceneId];
  if (!scene || scene.visibility !== 'public') return { ok: false, status: 403, code: 'SOURCE_NOT_PUBLIC' };
  if (!publicText) return { ok: false, status: 409, code: 'SOURCE_TEXT_EMPTY' };
  if (!ev.sceneId || !ev.traceId) return { ok: false, status: 409, code: 'SOURCE_TRACE_MISSING' };
  const traceExists = Array.isArray(scene?.traces) && scene.traces.some(t => t && t.id === ev.traceId);
  if (!traceExists) return { ok: false, status: 409, code: 'SOURCE_TRACE_MISSING' };
  return {
    ok: true,
    sourceRef: {
      eventId: ev.id,
      version: ev.version,
      kind: ev.kind || 'gamelet_result',
      instanceId: ev.instanceId || null,
      actorId: ev.actorId || null,
      witness: ev.witness || null,
      sceneId: ev.sceneId,
      traceId: ev.traceId,
      preset: ev.preset,
      tick: ev.tick,
      visibility: 'public',
    },
    sourceSnapshot: {
      eventId: ev.id,
      version: ev.version,
      publicText,
      visibility: 'public',
      summary: typeof ev.summary === 'string' ? ev.summary : publicText,
      title: typeof ev.title === 'string' ? ev.title : '',
      preset: ev.preset,
      tick: ev.tick,
    },
  };
}

function resolveClientSource(ctx, body, preset) {
  for (const field of FORBIDDEN_CLIENT_SOURCE_FIELDS) {
    if (Object.hasOwn(body, field)) {
      return { ok: false, status: 400, code: 'FORBIDDEN_CLIENT_SOURCE_FIELD' };
    }
  }
  const hasEventId = Object.hasOwn(body, 'sourceEventId');
  const hasVersion = Object.hasOwn(body, 'sourceVersion');
  if (!hasEventId && !hasVersion) return { ok: true, sourceRef: null, sourceSnapshot: null };
  if (
    typeof body.sourceEventId !== 'string' || !body.sourceEventId.trim()
    || !Number.isSafeInteger(body.sourceVersion) || body.sourceVersion < 1
  ) {
    return { ok: false, status: 400, code: 'INVALID_SOURCE_REF' };
  }
  const resolved = findGameletEvent(ctx, body.sourceEventId.trim(), body.sourceVersion, preset);
  return resolved || { ok: false, status: 404, code: 'SOURCE_EVENT_NOT_FOUND' };
}

function sanitizeFactSources(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 64)) {
    if (!isRecord(item)) continue;
    const factId = typeof item.factId === 'string' ? item.factId.trim().slice(0, 48) : '';
    const src = isRecord(item.source) ? item.source : item;
    const sourceType = typeof src.type === 'string'
      ? src.type.trim().slice(0, 32)
      : (typeof item.sourceType === 'string' ? item.sourceType.trim().slice(0, 32) : '');
    const sourceId = typeof src.id === 'string'
      ? src.id.trim().slice(0, 160)
      : (typeof item.sourceId === 'string' ? item.sourceId.trim().slice(0, 160) : '');
    const sourceLabel = typeof src.label === 'string'
      ? src.label.trim().slice(0, 80)
      : (typeof item.sourceLabel === 'string' ? item.sourceLabel.trim().slice(0, 80) : '');
    if (!factId || !sourceType) continue;
    const entry = { factId, sourceType, sourceId, sourceLabel };
    const actorId = typeof src.actorId === 'string' ? src.actorId.trim().slice(0, 48)
      : (typeof item.actorId === 'string' ? item.actorId.trim().slice(0, 48) : '');
    if (actorId) entry.actorId = actorId;
    const cardId = typeof src.cardId === 'string' ? src.cardId.trim().slice(0, 48)
      : (typeof item.cardId === 'string' ? item.cardId.trim().slice(0, 48) : '');
    if (cardId) entry.cardId = cardId;
    const linkedOcId = typeof src.linkedOcId === 'string' ? src.linkedOcId.trim().slice(0, 48)
      : (typeof item.linkedOcId === 'string' ? item.linkedOcId.trim().slice(0, 48) : '');
    if (linkedOcId) entry.linkedOcId = linkedOcId;
    const eventId = typeof src.eventId === 'string' ? src.eventId.trim().slice(0, 80)
      : (typeof item.eventId === 'string' ? item.eventId.trim().slice(0, 80) : '');
    if (eventId) entry.eventId = eventId;
    const sourceRev = typeof src.sourceRev === 'string' ? src.sourceRev.trim().slice(0, 32)
      : (typeof item.sourceRev === 'string' ? item.sourceRev.trim().slice(0, 32) : '');
    if (sourceRev) entry.sourceRev = sourceRev;
    const branch = typeof src.branch === 'string' ? src.branch.trim().slice(0, 48)
      : (typeof item.branch === 'string' ? item.branch.trim().slice(0, 48) : '');
    if (branch) entry.branch = branch;
    if (Number.isFinite(Number(src.tick ?? item.tick))) entry.tick = Math.max(0, Math.round(Number(src.tick ?? item.tick)));
    if (Number.isFinite(Number(src.lifeTick ?? item.lifeTick))) {
      entry.lifeTick = Math.max(0, Math.round(Number(src.lifeTick ?? item.lifeTick)));
    }
    if (Number.isFinite(Number(src.worldTick ?? item.worldTick))) {
      entry.worldTick = Math.max(0, Math.round(Number(src.worldTick ?? item.worldTick)));
    }
    const visibility = typeof src.visibility === 'string' ? src.visibility.trim().slice(0, 24)
      : (typeof item.visibility === 'string' ? item.visibility.trim().slice(0, 24) : '');
    if (visibility) entry.visibility = visibility;
    out.push(entry);
  }
  return out;
}

function resolveStoryDraftProvenance(ctx, body, preset) {
  if (!Object.hasOwn(body, 'storyDraftRef') || body.storyDraftRef === null || body.storyDraftRef === undefined) {
    return { ok: true, provenance: null };
  }
  const ref = body.storyDraftRef;
  if (!isRecord(ref) || typeof ref.storyRev !== 'string' || !ref.storyRev.trim()) {
    return { ok: false, status: 400, code: 'INVALID_STORY_DRAFT_REF' };
  }
  const sp = ctx.getKv('story_process_state');
  const factIds = Array.isArray(ref.factIds)
    ? ref.factIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().slice(0, 48)).slice(0, 64)
    : [];
  const factSources = sanitizeFactSources(ref.factSources);
  const standalone = ref.standaloneMode === true || sp?.standaloneMode === true;
  return {
    ok: true,
    provenance: {
      kind: 'story_process_draft',
      storyRev: ref.storyRev.trim().slice(0, 64),
      rev: Number.isSafeInteger(ref.rev) ? ref.rev : (sp?.rev || 1),
      syuzhetMode: typeof ref.syuzhetMode === 'string' ? ref.syuzhetMode.slice(0, 32) : (sp?.syuzhetMode || 'dramatic_irony'),
      standaloneMode: standalone,
      preset,
      factIds,
      ...(factSources.length > 0 ? { factSources } : {}),
      authorEditable: true,
    },
  };
}

function catalogWorks(index, preset, projectId) {
  const works = [];
  for (const [workId, entry] of Object.entries(index)) {
    if (!isRecord(entry) || entry.projectId !== projectId || entry.preset !== preset) continue;
    works.push({workId, title: typeof entry.title === 'string' ? entry.title : DEFAULT_TITLE, rev: entry.rev});
  }
  return works;
}

function readBoard({request, ctx, send}) {
  const params = searchParams(request);
  const preset = currentPreset(ctx);
  const projectId = activeProjectId(ctx);
  const catalogRaw = params.get('catalog');
  const catalog = catalogRaw === '1';
  // A stated workId selects a work even when empty: an empty one is refused, not the legacy draft.
  const askedWork = params.has('workId');
  const workId = params.get('workId') ?? '';
  if (catalogRaw !== null && !catalog) return send(400, {ok: false, code: 'INVALID_QUERY'});
  if (catalog && askedWork) return send(400, {ok: false, code: 'INVALID_QUERY'});
  if (catalog) {
    return send(200, {ok: true, preset, projectId, works: catalogWorks(readIndex(ctx), preset, projectId)});
  }
  if (askedWork) {
    const found = findWork(ctx, workId, preset, projectId);
    if (!found.ok) return send(found.status, {ok: false, code: found.code});
    return send(200, workPayload(preset, projectId, found.workId, found.entry, found.work));
  }
  const books = ctx.getKv('director_boards') || {};
  const current = books[preset] || {board: null, text: '', rev: 0};
  return send(200, {ok: true, preset, ...current});
}

function validShot(body) {
  return ['actorId', 'sceneId'].includes(body.field) &&
    /^data:image\/(png|jpeg|webp|gif);base64,/.test(body.dataUrl);
}

function workShotImage({ctx, body, response, found, send}) {
  if (!validShot(body)) return send(400, {ok: false, code: 'INVALID_SHOT_IMAGE'});
  let asset;
  uploadAsset(ctx, response, {slot: 'frame_director', dataUrl: body.dataUrl, filename: body.filename}, item => {
    asset = item;
    const index = readIndex(ctx);
    const entry = index[found.workId];
    if (!isRecord(entry)) return;
    const next = {...entry, assetRefs: mergeAssetRefs(entry.assetRefs, [item.url]), updatedAt: Date.now()};
    ctx.setKv(INDEX_KEY, {...index, [found.workId]: next});
  });
  if (asset) return send(200, {ok: true, url: asset.url});
  return;
}

function matchesCanonicalBoard(actual, expected) {
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') {
    return false;
  }
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  if (Array.isArray(actual)) {
    return actual.length === expected.length && actual.every((item, i) => matchesCanonicalBoard(item, expected[i]));
  }
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every(key => Object.hasOwn(actual, key) && matchesCanonicalBoard(actual[key], expected[key]));
}

function buildVerifiedSourceSnapshot(publicText, body) {
  const expectedBoard = makeBoard(publicText, {style: 'film'});
  const snapshot = readSnapshot(expectedBoard, publicText);
  if (!snapshot) return {ok: false, status: 409, code: 'SOURCE_TEXT_INVALID'};
  if (body.text !== undefined) {
    if (typeof body.text !== 'string' || body.text.trim() !== publicText) {
      return {ok: false, status: 409, code: 'SOURCE_TEXT_MISMATCH'};
    }
  }
  if (body.board !== undefined) {
    const clientBoard = editBoard(body.board, {type: 'replay'});
    if (!clientBoard.ok) return {ok: false, status: 400, code: 'INVALID_BOARD'};
    if (!matchesCanonicalBoard(body.board, snapshot.board)) {
      return {ok: false, status: 409, code: 'SOURCE_TEXT_MISMATCH'};
    }
  }
  return {ok: true, snapshot};
}

function writeWork({ctx, body, response, preset, projectId, send}) {
  const found = findWork(ctx, body.workId, preset, projectId);
  if (!found.ok) return send(found.status, {ok: false, code: found.code});
  if (scopeMismatch(body, preset, projectId)) return send(409, {ok: false, code: 'WORK_SCOPE_MISMATCH'});
  if (body.expectedRev !== found.entry.rev) return send(409, {ok: false, code: 'STALE_BOARD'});
  if (body.op === 'shotImage') return workShotImage({ctx, body, response, found, send});
  for (const field of FORBIDDEN_CLIENT_SOURCE_FIELDS) {
    if (Object.hasOwn(body, field)) return send(400, {ok: false, code: 'FORBIDDEN_CLIENT_SOURCE_FIELD'});
  }
  if (Object.hasOwn(body, 'sourceEventId') || Object.hasOwn(body, 'sourceVersion')) {
    return send(409, {ok: false, code: 'SOURCE_REF_IMMUTABLE'});
  }
  let snapshot;
  if (found.work.sourceSnapshot) {
    const checked = buildVerifiedSourceSnapshot(found.work.sourceSnapshot.publicText, body);
    if (!checked.ok) return send(checked.status, {ok: false, code: checked.code});
    snapshot = checked.snapshot;
  } else {
    snapshot = readSnapshot(body.board, body.text);
    if (!snapshot) return send(400, {ok: false, code: 'INVALID_BOARD'});
  }
  const title = readTitle(body.title, found.entry.title);
  if (title === null) return send(400, {ok: false, code: 'INVALID_WORK_TITLE'});
  const savedWork = {
    board: snapshot.board,
    text: snapshot.text,
    ...(found.work.sourceRef ? {sourceRef: found.work.sourceRef} : {}),
    ...(found.work.sourceSnapshot ? {sourceSnapshot: found.work.sourceSnapshot} : {}),
    ...(found.work.storyDraftProvenance ? {storyDraftProvenance: found.work.storyDraftProvenance} : {}),
  };
  const refs = mergeAssetRefs(found.entry.assetRefs, collectAssetRefs(snapshot.board, snapshot.text));
  const entry = {...found.entry, title, rev: found.entry.rev + 1, assetRefs: refs, updatedAt: Date.now()};
  commit(ctx, () => {
    ctx.setKv(workKey(found.workId), savedWork);
    ctx.setKv(INDEX_KEY, {...readIndex(ctx), [found.workId]: entry});
  });
  return send(200, workPayload(preset, projectId, found.workId, entry, savedWork));
}

// Copy makes a new identity from the current snapshot, including an unsaved conflict draft.
// expectedRev is deliberately not required and ignored: a client omits it, so an older server
// rejects the request (409 STALE_BOARD) instead of overwriting the legacy draft with a copy.
// Any workId in the body is ignored; the server mints the identity and starts at rev 1.
function copyWork({ctx, body, preset, projectId, send}) {
  if (scopeMismatch(body, preset, projectId)) return send(409, {ok: false, code: 'WORK_SCOPE_MISMATCH'});
  const hasCommandId = Object.hasOwn(body, 'commandId') && body.commandId !== undefined;
  const hasRequestId = Object.hasOwn(body, 'requestId') && body.requestId !== undefined;
  const hasCommand = hasCommandId || hasRequestId;
  if (hasCommandId && hasRequestId && body.commandId !== body.requestId) {
    return send(400, {ok: false, code: 'INVALID_COMMAND_ID'});
  }
  if (hasCommand && (typeof body.epoch !== 'string' || !body.epoch.trim())) {
    return send(400, {ok: false, code: 'INVALID_COMMAND'});
  }
  const command = hasCommand ? checkTurn(ctx, projectId, body, 'work-copy-receipt-v1') : null;
  if (command?.error) {
    return send(command.error === 'INVALID_COMMAND_ID' ? 400 : 409, {ok: false, code: command.error});
  }
  if (command?.prior) {
    const saved = ctx.getKv(JSON.stringify(['work-copy-receipt-v1', projectId, command.prior.commandId]), null);
    if (!isRecord(saved?.response)) return send(409, {ok: false, code: 'COMMAND_CONFLICT'});
    return send(200, {...saved.response, receipt: command.prior, replayed: true});
  }
  const source = resolveClientSource(ctx, body, preset);
  if (!source.ok) return send(source.status, {ok: false, code: source.code});
  const storyProv = resolveStoryDraftProvenance(ctx, body, preset);
  if (!storyProv.ok) return send(storyProv.status, {ok: false, code: storyProv.code});
  if (source.sourceRef && storyProv.provenance) {
    return send(400, {ok: false, code: 'CONFLICTING_SOURCE_REFS'});
  }
  let snapshot;
  if (source.sourceSnapshot) {
    const checked = buildVerifiedSourceSnapshot(source.sourceSnapshot.publicText, body);
    if (!checked.ok) return send(checked.status, {ok: false, code: checked.code});
    snapshot = checked.snapshot;
  } else {
    snapshot = readSnapshot(body.board, body.text);
    if (!snapshot) return send(400, {ok: false, code: 'INVALID_BOARD'});
  }
  const title = readTitle(body.title, DEFAULT_TITLE);
  if (title === null) return send(400, {ok: false, code: 'INVALID_WORK_TITLE'});
  const savedWork = {
    board: snapshot.board,
    text: snapshot.text,
    ...(source.sourceRef ? {sourceRef: source.sourceRef, sourceSnapshot: source.sourceSnapshot} : {}),
    ...(storyProv.provenance ? {storyDraftProvenance: storyProv.provenance} : {}),
  };
  const workId = crypto.randomUUID();
  const now = Date.now();
  const entry = {
    workId, projectId, preset, title, rev: 1,
    createdAt: now, updatedAt: now, assetRefs: collectAssetRefs(snapshot.board, snapshot.text),
    ...(source.sourceRef ? {sourceRef: source.sourceRef} : {}),
    ...(storyProv.provenance ? {storyDraftProvenance: storyProv.provenance} : {}),
  };
  const payload = workPayload(preset, projectId, workId, entry, savedWork);
  let receipt;
  commit(ctx, () => {
    ctx.setKv(workKey(workId), savedWork);
    ctx.setKv(INDEX_KEY, {...readIndex(ctx), [workId]: entry});
    if (command?.key) receipt = persistReceipt(ctx, command, entry.rev, {response: payload});
  });
  return send(200, receipt ? {...payload, receipt, replayed: false} : payload);
}

export async function handleBoard({method, request, response, ctx, independent = false}) {
  const send = (code, value) => ctx.sendJson(response, code, value);
  const body = method === 'POST' ? await ctx.readBody(request) : null;
  if (method === 'GET') {
    const params = searchParams(request);
    if (independent !== (params.has('catalog') || params.has('workId'))) return send(400,{ok:false,code:'INVALID_QUERY'});
    return readBoard({request, ctx, send});
  }
  if (!body) return send(405, {ok: false, code: 'METHOD_NOT_ALLOWED'});
  const directorOp = body.op || (Object.hasOwn(body, 'workId') ? 'work_write' : 'board_save');
  const directorGate = evaluateModuleGate(ctx.getKv, 'director', [directorOp]);
  if (!directorGate.ok) return send(directorGate.status, { ...directorGate, readOnly: true });
  const preset = currentPreset(ctx);
  const projectId = activeProjectId(ctx);
  if (independent !== (body.op === 'copy' || Object.hasOwn(body,'workId'))) return send(400,{ok:false,code:'INVALID_SCOPE'});
  if (body.op === 'copy') return copyWork({ctx, body, preset, projectId, send});
  // A stated workId selects a work scope even when empty, so a work request never edits the
  // legacy draft by accident. The legacy editor sends no workId at all.
  if (Object.hasOwn(body, 'workId')) return writeWork({ctx, body, response, preset, projectId, send});
  const books = ctx.getKv('director_boards') || {};
  const current = books[preset] || {board: null, text: '', rev: 0};
  if (body.preset !== preset || body.expectedRev !== current.rev) return send(409, {ok: false, code: 'STALE_BOARD'});
  if (body.op === 'shotImage') {
    if (!validShot(body)) return send(400, {ok: false, code: 'INVALID_SHOT_IMAGE'});
    let asset;
    uploadAsset(ctx, response, {slot: 'frame_director', dataUrl: body.dataUrl, filename: body.filename}, item => {
      asset = item;
      const drafts = ctx.getKv('director_images') || {};
      ctx.setKv('director_images', {...drafts, [item.assetId]: item.url});
    });
    if (asset) return send(200, {ok: true, url: asset.url});
    return;
  }
  if (isRecord(body.board) && body.board.timeline !== undefined) {
    const tlCheck = validateTimeline(body.board.timeline, Array.isArray(body.board.shots) ? body.board.shots : []);
    if (!tlCheck.ok) {
      return send(400, {ok: false, code: tlCheck.code, reason: tlCheck.reason});
    }
  }
  const result = editBoard(body.board, {type: 'replay'});
  if (!result.ok || typeof body.text !== 'string' || body.text.length > MAX_TEXT || result.board.shots.length > MAX_SHOTS) {
    return send(400, {ok: false, code: 'INVALID_BOARD'});
  }
  const next = {board: result.board, text: body.text, rev: current.rev + 1};
  ctx.setKv('director_boards', {...books, [preset]: next});
  return send(200, {ok: true, preset, ...next});
}
