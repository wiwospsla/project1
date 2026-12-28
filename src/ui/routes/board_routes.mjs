import crypto from 'node:crypto';
import {uploadAsset} from './asset_routes.mjs';
import {editBoard} from '../../core/direction.mjs';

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
  const result = editBoard(board, {type: 'replay'});
  if (!result.ok || typeof text !== 'string' || text.length > MAX_TEXT) return null;
  if (result.board.shots.length > MAX_SHOTS) return null;
  return {board: result.board, text};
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
  return {
    ok: true, preset, projectId, workId,
    title: typeof entry.title === 'string' ? entry.title : DEFAULT_TITLE,
    board: work.board ?? null,
    text: typeof work.text === 'string' ? work.text : '',
    rev: entry.rev,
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

function writeWork({ctx, body, response, preset, projectId, send}) {
  const found = findWork(ctx, body.workId, preset, projectId);
  if (!found.ok) return send(found.status, {ok: false, code: found.code});
  if (scopeMismatch(body, preset, projectId)) return send(409, {ok: false, code: 'WORK_SCOPE_MISMATCH'});
  if (body.expectedRev !== found.entry.rev) return send(409, {ok: false, code: 'STALE_BOARD'});
  if (body.op === 'shotImage') return workShotImage({ctx, body, response, found, send});
  const snapshot = readSnapshot(body.board, body.text);
  if (!snapshot) return send(400, {ok: false, code: 'INVALID_BOARD'});
  const title = readTitle(body.title, found.entry.title);
  if (title === null) return send(400, {ok: false, code: 'INVALID_WORK_TITLE'});
  const refs = mergeAssetRefs(found.entry.assetRefs, collectAssetRefs(snapshot.board, snapshot.text));
  const entry = {...found.entry, title, rev: found.entry.rev + 1, assetRefs: refs, updatedAt: Date.now()};
  commit(ctx, () => {
    ctx.setKv(workKey(found.workId), {board: snapshot.board, text: snapshot.text});
    ctx.setKv(INDEX_KEY, {...readIndex(ctx), [found.workId]: entry});
  });
  return send(200, workPayload(preset, projectId, found.workId, entry, snapshot));
}

// Copy makes a new identity from the current snapshot, including an unsaved conflict draft.
// expectedRev is deliberately not required and ignored: a client omits it, so an older server
// rejects the request (409 STALE_BOARD) instead of overwriting the legacy draft with a copy.
// Any workId in the body is ignored; the server mints the identity and starts at rev 1.
function copyWork({ctx, body, preset, projectId, send}) {
  if (scopeMismatch(body, preset, projectId)) return send(409, {ok: false, code: 'WORK_SCOPE_MISMATCH'});
  const snapshot = readSnapshot(body.board, body.text);
  if (!snapshot) return send(400, {ok: false, code: 'INVALID_BOARD'});
  const title = readTitle(body.title, DEFAULT_TITLE);
  if (title === null) return send(400, {ok: false, code: 'INVALID_WORK_TITLE'});
  const workId = crypto.randomUUID();
  const now = Date.now();
  const entry = {
    workId, projectId, preset, title, rev: 1,
    createdAt: now, updatedAt: now, assetRefs: collectAssetRefs(snapshot.board, snapshot.text),
  };
  commit(ctx, () => {
    ctx.setKv(workKey(workId), {board: snapshot.board, text: snapshot.text});
    ctx.setKv(INDEX_KEY, {...readIndex(ctx), [workId]: entry});
  });
  return send(200, workPayload(preset, projectId, workId, entry, snapshot));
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
  const result = editBoard(body.board, {type: 'replay'});
  if (!result.ok || typeof body.text !== 'string' || body.text.length > MAX_TEXT || result.board.shots.length > MAX_SHOTS) {
    return send(400, {ok: false, code: 'INVALID_BOARD'});
  }
  const next = {board: result.board, text: body.text, rev: current.rev + 1};
  ctx.setKv('director_boards', {...books, [preset]: next});
  return send(200, {ok: true, preset, ...next});
}
