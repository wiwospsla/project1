import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMondstadtSession, observeProjection, dispatchCommand } from '../shell/mondstadt_session.mjs';
import { createDuelState, DEFAULT_TEXT_MAPPING, stepDuelTurn, computeDuelHash,
  projectDuelTheater, applyDuelOptions } from '../core/duel_layer_b.mjs';
import { createFestivalState, applyFestivalAction, computeFestivalHash, projectFestivalView,
  overlayMatchEvents, configureFestivalActor, stepFestivalAutonomousTick, exportEventSnapshotChunk,
  detachEventFromState, importEventSnapshotChunk, mergeEventSnapshots, splitEventSnapshot,
  computeNarrativeDispatchChain } from '../core/festival_kernel.mjs';
import { createDefaultWindblumeEmergence, injectPotential, setChannelRoute, stepEmergenceToTick,
  computeEmergenceHash, projectBubbleLanes } from '../core/emergence_engine.mjs';
import { createDirectorState, collectSignalFromBubble, offerNextStorylet, resolveOffer,
  evaluateStagHuntRound, updateTrustBelief, extractCandidateProposition,
  evaluatePropositionChain } from '../core/event_director.mjs';
import { createDailyRhythmState, applyDailyEvent, snapshotDailyRhythm, advanceStoryOrGame,
  parseCasualTxtToDraft } from '../core/slice_of_life.mjs';
import { DEFAULT_NPCS } from '../core/rp_engine.mjs';
import { handleOpsRoute } from './routes/ops_routes.mjs';
import { handleWorldModelRoute } from './routes/world_model_routes.mjs';
import { artHandler } from './routes/art_routes.mjs';
import { createProductionController } from './routes/production_routes.mjs';
import { handleBoard } from './routes/board_routes.mjs';
import { createProjectRuntime } from '../infrastructure/project_runtime.mjs';
import { activateRuntime } from './routes/project_activation.mjs';
import { handleGallery, handleMemoryRecall, handlePersona } from './routes/gallery_routes.mjs';
import { ensureMemoryStoreSchema, rebuildMemoryStoreAsync, scheduleMemoryBackfill, syncKvWriteMemories,
  resetMemorySyncCursors, markRequestActivity } from '../infrastructure/memory_store_sqlite.mjs';
import { mediaAt, mediaKey } from '../core/subject_index.mjs';
import { handleStyle, handlePreferences } from './routes/story_style.mjs';
import { handleStyleRoute } from './routes/style_routes.mjs';
import { handleRenderOutputRoute } from './routes/render_output_routes.mjs';
import { handlePluginSlotRoute } from './routes/plugin_slot_routes.mjs';
import { handleSubjects } from './routes/subject_routes.mjs';
import { handleAssetRoute } from './routes/asset_routes.mjs';
import { handleAssetImportRoute } from './routes/asset_import_routes.mjs';
import { handleStudioRoute } from './routes/studio_routes.mjs';
import { createLifeController } from './routes/life_routes.mjs';
import { handleRpRoute } from './routes/rp_routes.mjs';
import { handleOcStoryRoute } from './routes/oc_story_routes.mjs';
import { handleStreamRoute } from './routes/stream_routes.mjs';
import { handleStoryAxisRoute } from './routes/story_axis_routes.mjs';
import { handleQualityReviewRoute } from './routes/quality_review_routes.mjs';
import { handleSystemRoute } from './routes/system_routes.mjs';
import { safeResolveAssetPath } from '../infrastructure/security_guards.mjs';
import {
  buildSceneBackdropSvg,
  buildPortraitSvg,
} from '../core/live_ui_schema.mjs';
import { DSMP_NPCS } from '../core/presets.mjs';
import { createGearState } from '../core/gear_bus.mjs';
import { createDefaultOcGraph } from '../core/oc_mind_engine.mjs';
import { createDiagnostics } from '../infrastructure/diagnostics.mjs';
import { checkpointSqlite, listSqliteBackups, maybeAutoCheckpoint } from '../infrastructure/sqlite_ops.mjs';
import { createIntegrityCheckScheduler } from '../infrastructure/sqlite_integrity_worker.mjs';
import { createKvRawCache, readKvWithCache, writeKvWithGuard,
  createPostBackfillCheckpointScheduler } from '../infrastructure/kv_wal_guard.mjs';
import { createKvWriteScheduler } from '../infrastructure/kv_write_scheduler.mjs';
import { createFullBackupStore } from '../infrastructure/full_backup_store.mjs';
import {
  KV_SHARD_THRESHOLD_BYTES, KV_SHARD_CHUNK_BYTES,
  shardValue, joinShards, isShardHeader, shardKeyFor, shardKeyPrefix,
} from '../core/kv_shard.mjs';

import { STATIC_ASSETS as assets } from './static_whitelist.mjs';
import { handlePageRoute, renderWorkbenchHtml } from './page_routes.mjs';

const FILE = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(FILE), '..', '..');
const STATIC = join(dirname(FILE), 'static');
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const DEFAULT_WAL_LIMIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_WAL_CHECKPOINT_WRITES = 200;
const DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES = 1024 * 1024;
const DEFAULT_WAL_RETRY = { max: 5, baseMs: 1000, healthCooldownMs: 60 * 1000 };
const DEFAULT_KV_WARN_BYTES = 1024 * 1024;

const defaultConfig = {
  uiMode: 'rpg_theater',
  theme: 'mondstadt_parchment',
  typewriterMs: 18,
  showGovernorHud: true
};

const assetExtensions = new Map([['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'],
  ['image/gif', '.gif'], ['audio/mpeg', '.mp3'], ['audio/ogg', '.ogg'], ['audio/wav', '.wav']]);

const assetMimes = new Map([...assetExtensions].map(([mime, ext]) => [ext, mime]));
const ACTOR_SLOT_MAP = Object.freeze({ '温迪': 'actor_venti', '迪卢克': 'actor_diluc', '琴': 'actor_jean',
  '芙萝拉': 'actor_flora', '安柏': 'actor_amber', '旅者': 'actor_traveler', Technoblade: 'actor_technoblade',
  Philza: 'actor_philza', Tommy: 'actor_tommy', Ranboo: 'actor_ranboo', Dream: 'actor_dream' });

const allowedSlots = new Set([
  'bg', 'portrait', 'avatar', 'bgm',
  'portrait_neutral', 'portrait_happy', 'portrait_think', 'portrait_sad', 'portrait_surprise',
  'portrait_expr', 'portrait_outfit',
  ...Object.values(ACTOR_SLOT_MAP),
  ...Object.values(ACTOR_SLOT_MAP).map((s) => `${s}_expr`),
  ...Object.values(ACTOR_SLOT_MAP).map((s) => `${s}_outfit`),
]);

const mappingChoices = {
  pov: ['observer', 'first_person', 'tactical'],
  causalLayer: ['hidden', 'summary', 'full'],
  detailLevel: ['terse', 'normal', 'rich'],
  focusFilter: ['all', 'damage', 'resource', 'intent', 'promise', 'witness', 'rumor']
};

function ensureFile(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!existsSync(filePath)) writeFileSync(filePath, JSON.stringify(obj, null, 2));
}

function sendJson(response, status, obj) {
  const body = JSON.stringify(obj);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

async function readBody(request, allowEmpty = false) {
  let body = '';
  let size = 0;
  request.setEncoding('utf8');
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += Buffer.byteLength(chunk, 'utf8');
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RangeError('BODY_TOO_LARGE');
    }
    body += chunk;
  }
  if (allowEmpty && !body.trim()) return {};
  const value = JSON.parse(body);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyntaxError('Expected a JSON object');
  }
  return value;
}

function mergeTextMapping(current, updates) {
  const next = { ...current };
  for (const [key, choices] of Object.entries(mappingChoices)) {
    if (!Object.hasOwn(updates, key)) continue;
    if (!choices.includes(updates[key])) return null;
    next[key] = updates[key];
  }
  if (Object.hasOwn(updates, 'memoryWindow')) {
    const value = updates.memoryWindow;
    if (!Number.isFinite(value)) return null;
    next.memoryWindow = Math.max(1, Math.min(10, Math.trunc(value)));
  }
  return next;
}

export function createMondstadtRpgServer({
  configPath = resolve(ROOT, 'config', 'app_config.json'),
  dataPath = resolve(ROOT, 'data', 'user_data.json'),
  dbPath = resolve(ROOT, 'data', 'rp_store.sqlite'),
  assetsDir = resolve(ROOT, 'assets'),
  lifeTestInterval, imageGenerator, sessionOptions = {},
  walOptions = {}, healthCheckOptions = {}
} = {}) {
  const generateArt = artHandler(process.env.P1_IMAGE_ADAPTER,imageGenerator);
  const session = createMondstadtSession(sessionOptions);
  const diag = createDiagnostics();
  let traceCounter = 0;

  function saveUserData(session) {
    const { worldHash, tick, eventSeq, paramVersion, eventLog } = session;
    const data = { worldHash, tick, eventSeq, paramVersion, eventLog };
    mkdirSync(dirname(dataPath), { recursive: true });
    writeFileSync(dataPath, JSON.stringify(data, null, 2));
  }

  function readConfig() {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  }

  function snapshot() {
    return {
      rpg: observeProjection('rpg_theater', session),
      governor: observeProjection('governor_cockpit', session)
    };
  }

  ensureFile(configPath, defaultConfig);
  saveUserData(session);
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(assetsDir, { recursive: true });

  const assetRoot = resolve(assetsDir);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA wal_autocheckpoint = 200;');
  db.exec('PRAGMA journal_size_limit = 8388608;');
  const walLimitBytes = Number.isFinite(walOptions.limitBytes) && walOptions.limitBytes > 0
    ? Math.trunc(walOptions.limitBytes)
    : DEFAULT_WAL_LIMIT_BYTES;
  const walCheckpointThresholdBytes = Number.isFinite(walOptions.thresholdBytes) && walOptions.thresholdBytes >= 0
    ? Math.trunc(walOptions.thresholdBytes)
    : DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES;
  const walCheckpointWrites = Number.isFinite(walOptions.checkpointEveryWrites) && walOptions.checkpointEveryWrites > 0
    ? Math.trunc(walOptions.checkpointEveryWrites)
    : DEFAULT_WAL_CHECKPOINT_WRITES;
  const walCheckpointIntervalMs = Number.isFinite(walOptions.checkpointIntervalMs) && walOptions.checkpointIntervalMs >= 0
    ? Math.trunc(walOptions.checkpointIntervalMs)
    : DEFAULT_WAL_CHECKPOINT_INTERVAL_MS;
  const walLogWarn = typeof walOptions.onWarn === 'function'
    ? walOptions.onWarn
    : (msg) => console.warn(msg);
  const walSetInterval = typeof walOptions.setIntervalFn === 'function' ? walOptions.setIntervalFn : setInterval;
  const walClearInterval = typeof walOptions.clearIntervalFn === 'function' ? walOptions.clearIntervalFn : clearInterval;
  const walSetTimeout = typeof walOptions.setTimeoutFn === 'function' ? walOptions.setTimeoutFn : setTimeout;
  const walClearTimeout = typeof walOptions.clearTimeoutFn === 'function' ? walOptions.clearTimeoutFn : clearTimeout;
  const walAutoCp = typeof walOptions.autoCheckpointFn === 'function' ? walOptions.autoCheckpointFn : maybeAutoCheckpoint;
  const intOpt = (v, fb) => (Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fb);
  const walRetryMax = intOpt(walOptions.startupRetryMax, DEFAULT_WAL_RETRY.max);
  const walRetryBaseMs = intOpt(walOptions.startupRetryBaseMs, DEFAULT_WAL_RETRY.baseMs);
  const walHealthCooldownMs = intOpt(walOptions.healthRetryCooldownMs, DEFAULT_WAL_RETRY.healthCooldownMs);
  const kvWarnBytes = intOpt(walOptions.kvWarnBytes, DEFAULT_KV_WARN_BYTES);
  const kvOversizedMap = new Map();
  let walWritesSinceCheckpoint = 0;
  let walCheckpointTimer = null, walRetryTimer = null, walStopped = false, lastWalWarnedOverLimit = false;
  let lastWalSuccessAt = 0, lastWalHealthAttemptAt = 0, walStartupRetries = 0;
  function readWalBytes() {
    if (dbPath === ':memory:') return 0;
    try { return statSync(`${dbPath}-wal`).size; } catch { return 0; }
  }
  function checkWalAlert(bytes, source = 'health') {
    const overLimit = bytes > walLimitBytes;
    if (overLimit && !lastWalWarnedOverLimit) {
      walLogWarn(`[WAL_ALERT] source=${source} walBytes=${bytes} limitBytes=${walLimitBytes} db=${basename(String(dbPath))}`);
    }
    lastWalWarnedOverLimit = overLimit;
    return overLimit;
  }
  function clearWalRetryTimer() {
    if (walRetryTimer !== null) { walClearTimeout(walRetryTimer); walRetryTimer = null; }
  }
  function needsWalRetry(res) {
    if (!res) return false;
    const after = Number.isFinite(res.walBytesAfter) ? res.walBytesAfter : readWalBytes();
    return Number(res.checkpoint?.busy ?? 0) > 0 || (walCheckpointThresholdBytes > 0 && after > walCheckpointThresholdBytes);
  }
  function runAutoCheckpoint(reason = 'periodic') {
    if (walStopped || dbPath === ':memory:') return null;
    try {
      const res = walAutoCp(db, dbPath, { thresholdBytes: walCheckpointThresholdBytes, mode: 'TRUNCATE' });
      const busy = Number(res?.checkpoint?.busy ?? 0);
      if (res?.ran && !busy) { walWritesSinceCheckpoint = 0; lastWalSuccessAt = Date.now(); }
      if (!needsWalRetry(res)) clearWalRetryTimer();
      checkWalAlert(res?.walBytesAfter ?? readWalBytes(), reason);
      return res;
    } catch { return null; }
  }
  const postBackfillCp = createPostBackfillCheckpointScheduler({
    runCheckpoint: runAutoCheckpoint, needsRetry: needsWalRetry, isStopped: () => walStopped,
    isMemory: () => dbPath === ':memory:', onResult: (res) => { autoCpRes = res; },
  });
  function scheduleStartupRetry(res) {
    if (walStopped || dbPath === ':memory:' || walRetryTimer !== null) return;
    if (!needsWalRetry(res) || walStartupRetries >= walRetryMax) return;
    const delayMs = walRetryBaseMs * (2 ** walStartupRetries++);
    walRetryTimer = walSetTimeout(() => {
      walRetryTimer = null;
      if (walStopped) return;
      const nextRes = runAutoCheckpoint(`startup_retry_${walStartupRetries}`);
      if (nextRes) autoCpRes = nextRes;
      scheduleStartupRetry(nextRes);
    }, delayMs);
    walRetryTimer?.unref?.();
  }
  let autoCpRes = runAutoCheckpoint('startup');
  scheduleStartupRetry(autoCpRes);
  function startWalTimer() {
    if (walStopped || walCheckpointTimer !== null || dbPath === ':memory:' || walCheckpointIntervalMs <= 0) return;
    walCheckpointTimer = walSetInterval(() => { runAutoCheckpoint('interval'); }, walCheckpointIntervalMs);
    walCheckpointTimer?.unref?.();
  }
  function stopWalTimer() {
    walStopped = true;
    clearWalRetryTimer();
    postBackfillCp.clear();
    if (walCheckpointTimer !== null) { walClearInterval(walCheckpointTimer); walCheckpointTimer = null; }
  }
  startWalTimer();
  db.exec('CREATE TABLE IF NOT EXISTS rp_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  db.exec(`
    CREATE TABLE IF NOT EXISTS uploaded_assets (
      asset_id TEXT PRIMARY KEY,
      slot TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  ensureMemoryStoreSchema(db);

  const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const selectKvShardRows = db.prepare("SELECT key, value FROM rp_kv WHERE key >= ? AND key < ?");
  const selectKvShardKeys = db.prepare("SELECT key FROM rp_kv WHERE key >= ? AND key < ?");
  const deleteKv = db.prepare('DELETE FROM rp_kv WHERE key = ?');
  const upsertKv = db.prepare(`
    INSERT INTO rp_kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const kvRawCache = createKvRawCache();
  const invalidateKvCache = (key) => kvRawCache.invalidate(key);
  const insertAsset = db.prepare(`
    INSERT INTO uploaded_assets (asset_id, slot, filename, mime, path, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const deleteAssetRow = db.prepare('DELETE FROM uploaded_assets WHERE asset_id = ?');
  const selectAssetMime = db.prepare('SELECT mime FROM uploaded_assets WHERE path = ?');
  const selectAssets = db.prepare(`
    SELECT asset_id AS assetId, slot, filename, mime, '/assets/' || path AS url, created_at AS createdAt
    FROM uploaded_assets
    ORDER BY created_at DESC, rowid DESC
  `);

  function getKv(key, fallback) {
    const p = kvWriteScheduler.getPending(key);
    if (p.hit) return p.value;
    return readKvWithCache({ key, fallback, selectKv, isShardHeader, shardKeyFor, joinShards,
      cache: kvRawCache, onWarn: walLogWarn });
  }

  const rpDomains = new Set(['duel_state', 'last_settlement', 'festival_state', 'daily_rhythm_state',
    'rp_mainline_state', 'world_sim_plus_state', 'oc_mind_graph_state', 'story_process_state',
    'unified_studio_state', 'emergence_state', 'director_state', 'director_trust', 'gear_bus_state',
    'author_preferences_v1', 'rp_projects_index']);
  let runtimeVersion = 0, memorySyncSuppressed = false;
  const integrityQc = createIntegrityCheckScheduler({ db, dbPath, options: healthCheckOptions });
  function persistKvNow(key, obj, rawJson) {
    const safeKey = String(key);
    const { bytes, isSharded, shardCount, maxRowBytes, wrote } = writeKvWithGuard({
      key, raw: rawJson ?? JSON.stringify(obj), selectKv, selectKvShardRows, selectKvShardKeys, upsertKv, deleteKv,
      shardKeyPrefix, shardValue, thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
      chunkBytes: KV_SHARD_CHUNK_BYTES, cache: kvRawCache,
    });
    if (wrote) walWritesSinceCheckpoint += 1;
    if (isSharded) walLogWarn(`[KV_SIZE_SHARDED] key=${safeKey} bytes=${bytes} shards=${shardCount}`);
    if (maxRowBytes > kvWarnBytes) {
      kvOversizedMap.set(key, maxRowBytes);
      walLogWarn(`[KV_SIZE_ALERT] key=${safeKey} bytes=${maxRowBytes} limitBytes=${kvWarnBytes}`);
    } else kvOversizedMap.delete(key);
    if (rpDomains.has(key)) {
      runtimeVersion++;
      invalidateKvCache('rp_undo_revision');
      upsertKv.run('rp_undo_revision', 'null');
    }
    if (!memorySyncSuppressed && (key === 'unified_studio_state' || key === 'oc_mind_graph_state')) {
      syncKvWriteMemories(db, key, obj, { getPreset: () => getKv('rp_mainline_state')?.preset, onWarn: walLogWarn });
    }
    if (walWritesSinceCheckpoint >= walCheckpointWrites) {
      walWritesSinceCheckpoint = 0;
      runAutoCheckpoint('writes');
    }
  }
  const kvWriteScheduler = createKvWriteScheduler({
    writeFn: persistKvNow,
    idleWindowMs: walOptions.kvDeferIdleWindowMs,
    deferThresholdBytes: walOptions.kvDeferThresholdBytes,
    onError: (err, info) => walLogWarn(`[KV_DEFER_ERR] key=${info?.key} phase=${info?.phase}: ${err?.message ?? err}`),
  });
  function setKv(key, obj) {
    if (inTxDepth > 0) {
      if (kvWriteScheduler.hasPending(key)) kvWriteScheduler.clearPending(key);
      persistKvNow(key, obj);
      return;
    }
    kvWriteScheduler.scheduleWrite(key, obj);
  }
  let inTxDepth = 0;
  function transaction(callback) {
    const isOuter = inTxDepth === 0;
    inTxDepth += 1;
    if (isOuter) db.exec('BEGIN IMMEDIATE;');
    try {
      callback();
      if (isOuter) db.exec('COMMIT;');
    } catch (error) {
      if (isOuter) {
        try { db.exec('ROLLBACK;'); } catch { /* already rolled back */ }
      }
      throw error;
    } finally {
      inTxDepth -= 1;
    }
  }

  let duelState = getKv('duel_state', createDuelState({ seed: 42 }));
  let lastSettlement = getKv('last_settlement', null);
  let festivalState = getKv('festival_state', createFestivalState({ seed: 42 }));
  let emergenceState = getKv('emergence_state', createDefaultWindblumeEmergence());
  function saveEmergence(state) {
    setKv('emergence_state', state);
    emergenceState = state;
  }
  function emergenceSnapshot(focusId = '') {
    return {
      ok: true,
      emergenceHash: computeEmergenceHash(emergenceState),
      lanes: projectBubbleLanes(emergenceState, { focusId: String(focusId || '') }),
    };
  }
  let directorState = getKv('director_state', createDirectorState());
  let trustBelief = getKv('director_trust', 0.5);
  let dailyState = getKv('daily_rhythm_state', createDailyRhythmState({ t0: 0 }));
  let gearState = createGearState(getKv('gear_bus_state', {}));
  function saveGear(next) {
    setKv('gear_bus_state', next);
    gearState = next;
  }
  function getOcGraph(presetHint = '') {
    const saved = getKv('oc_mind_graph_state');
    if (saved && Array.isArray(saved.nodes) && saved.nodes.length > 0) return saved;
    const preset = presetHint || (getKv('rp_mainline_state')?.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
    const fresh = createDefaultOcGraph(preset);
    setKv('oc_mind_graph_state', fresh);
    return fresh;
  }
  function saveDaily(next) {
    setKv('daily_rhythm_state', next);
    dailyState = next;
  }
  function saveDirector(state, belief = trustBelief) {
    transaction(() => {
      setKv('director_state', state);
      setKv('director_trust', belief);
    });
    directorState = state;
    trustBelief = belief;
  }
  function directorSnapshot() {
    return { ok: true, director: directorState, trustBelief };
  }
  function festivalQualities() {
    return { duskCommitted: Boolean(festivalState.commitments?.dusk), act: festivalState.act };
  }
  let textMapping = getKv('text_mapping', { ...DEFAULT_TEXT_MAPPING });
  let assetSlots = getKv('asset_slots', {});

  function saveFestival(state) {
    setKv('festival_state', state);
    festivalState = state;
  }

  function festivalSnapshot(viewerId = 'player') {
    const view = projectFestivalView(festivalState, {
      viewerId: String(viewerId || 'player'),
      skin: skinFromSlots(),
      textMapping
    });
    return {
      ok: true,
      worldHash: computeFestivalHash(festivalState),
      act: festivalState.act,
      config: festivalState.config,
      actors: festivalState.actors || {},
      view
    };
  }

  function saveDuel(state, settlement) {
    transaction(() => {
      setKv('duel_state', state);
      setKv('last_settlement', settlement);
    });
    duelState = state;
    lastSettlement = settlement;
  }

  function skinFromSlots() {
    return {
      bg: assetSlots.bg?.url,
      portrait: assetSlots.portrait?.url,
      avatar: assetSlots.avatar?.url
    };
  }

  function portraitSlotFor(id, rpState) {
    if (id === 'techno') return 'actor_technoblade';
    if (Object.hasOwn(DEFAULT_NPCS, id) || Object.hasOwn(DSMP_NPCS, id)) return `actor_${id}`;
    return `portraitbyid_${rpState.preset || 'windblume'}_${Buffer.from(id).toString('base64url')}`;
  }
  function resolveStageVisuals(rpState, liveUi, speaker = '') {
    const cleanSpk = String(speaker || '').split(/[·\s]/)[0].trim();
    const who = (cleanSpk && cleanSpk !== '叙述者') ? cleanSpk : (liveUi.companion || rpState.companion || '温迪');
    const matches = Object.entries(rpState?.relationships || {}).filter(([, n]) => n?.name === who);
    const [id, matchedActor] = matches.length === 1 ? matches[0] : ['', null];
    const mood = matchedActor?.mood || liveUi.mood || '平静';
    const slotKey = id ? portraitSlotFor(id, rpState) : 'portrait';
    const media = getKv('unified_studio_state')?.cube?.mediaBindings;
    const frame = media?.[mediaKey(rpState.preset,slotKey,'image','default')];
    const customPortrait = frame?.url || assetSlots[slotKey]?.url || assetSlots.portrait?.url;
    const framing = frame?.lookId ? {x:frame.x,y:frame.y,zoom:frame.zoom} : null;
    const sceneSlotKey = 'scene_' + String(rpState.scene || 'windblume_plaza').replace(/[^a-zA-Z0-9_-]/g, '_');
    const inherited = assetSlots[sceneSlotKey]?.url || assetSlots.bg?.url;
    const customBg = mediaAt(media,rpState.preset,sceneSlotKey,'image',rpState.slot,inherited).url;
    const music = mediaAt(media,rpState.preset,sceneSlotKey,'music',rpState.slot,assetSlots.bgm?.url);
    const customAvatar = assetSlots.avatar?.url || assetSlots.actor_traveler?.url || null;
    return {
      music,
      backdrop: customBg || buildSceneBackdropSvg(rpState.scene, rpState.slot),
      backdropSlot: sceneSlotKey,
      backdropCustom: Boolean(customBg),
      framing, portrait: customPortrait || buildPortraitSvg(who, mood),
      portraitSpeaker: who,
      portraitMood: mood,
      portraitSlot: slotKey,
      portraitCustom: Boolean(customPortrait),
      portraitExpr: assetSlots[`${slotKey}_expr`]?.url || assetSlots.portrait_expr?.url || null,
      portraitOutfit: assetSlots[`${slotKey}_outfit`]?.url || assetSlots.portrait_outfit?.url || null,
      portraitExprSlot: `${slotKey}_expr`,
      portraitOutfitSlot: `${slotKey}_outfit`,
      playerAvatar: customAvatar || buildPortraitSvg(rpState.playerName || '旅者', '在场'),
    };
  }

  function duelSnapshot() {
    return {
      ...duelState,
      stateHash: computeDuelHash(duelState),
      lastSettlement,
      theater: lastSettlement ? projectDuelTheater(lastSettlement, { skin: skinFromSlots(), textMapping }) : null
    };
  }

  function listAssets() {
    return selectAssets.all();
  }

  function serveAsset(response, rawPath) {
    let assetFile;
    try {
      assetFile = decodeURIComponent(rawPath.slice('/assets/'.length));
    } catch {
      return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    }

    if (!assetFile || assetFile.includes('..') || /[\\/:\0]/.test(assetFile) || assetFile !== basename(assetFile)) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    }

    const safeAsset = safeResolveAssetPath(assetRoot, assetFile);
    if (!safeAsset.ok) return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    const filePath = safeAsset.path;
    if (dirname(filePath) !== assetRoot) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    }

    const mime = selectAssetMime.get(assetFile)?.mime ?? assetMimes.get(extname(assetFile).toLowerCase());
    if (!assetExtensions.has(mime)) {
      return sendJson(response, 404, { ok: false, code: 'NOT_FOUND' });
    }

    const stats = lstatSync(filePath, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    }
    if (!stats?.isFile()) {
      return sendJson(response, 404, { ok: false, code: 'NOT_FOUND' });
    }

    const content = readFileSync(filePath);
    response.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff'
    });
    return response.end(content);
  }

  const backupDir = dbPath === ':memory:' ? resolve(ROOT, 'data', 'backups') : join(dirname(resolve(dbPath)), 'backups');
  const getAppVersion = () => {
    try { return JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
  };
  const fullBackupStore = createFullBackupStore({ db, backupDir, assetRoot, getAppVersion });
  const startedAt = Date.now();
  integrityQc.runStartupCheck();
  integrityQc.start();

  function healthReport() {
    const tables = integrityQc.readTables();
    const { integrity } = integrityQc.getCached();
    let walBytes = readWalBytes();
    if (walBytes > walLimitBytes && !walStopped && dbPath !== ':memory:') {
      const now = Date.now();
      if (now - lastWalSuccessAt >= walHealthCooldownMs && now - lastWalHealthAttemptAt >= walHealthCooldownMs) {
        lastWalHealthAttemptAt = now;
        runAutoCheckpoint('health_fallback');
        walBytes = readWalBytes();
      }
    }
    const walOverLimit = checkWalAlert(walBytes, 'health');
    let version = 'unknown';
    try {
      version = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version;
    } catch {
      // Keep the placeholder version.
    }
    const key = String(process.env.P1_LLM_API_KEY || '').trim();
    const base = String(process.env.P1_LLM_BASE_URL || '').trim();
    return {
      ok: integrity === 'ok',
      version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      nodeVersion: process.version,
      pid: process.pid,
      db: {
        path: dbPath,
        integrity,
        walBytes,
        walOverLimit,
        tables,
        walAutocheckpoint: 200,
        autoCheckpointRan: Boolean(autoCpRes?.ran),
        kvOversized: [...kvOversizedMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([k, bytes]) => ({ key: k, bytes })),
      },
      llm: { configured: Boolean(key && base), baseUrlPresent: Boolean(base), model: process.env.P1_LLM_MODEL || '' },
      routes: { safeMode: process.env.P1_SAFE_MODE === '1' },
      backupsCount: listSqliteBackups(backupDir).length
    };
  }

  const projectRuntime = createProjectRuntime(db,rpDomains);
  const routeCtx = {
    inactiveReferences:projectRuntime.inactiveReferences, maxBodyBytes: MAX_BODY_BYTES,
    db, backupDir, fullBackupStore, diag, healthReport, sendJson, readBody, getKv, setKv, transaction, getOcGraph,
    withMemorySyncSuppressed(fn) { memorySyncSuppressed = true; try { return fn(); } finally { memorySyncSuppressed = false; } },
    listAssets, assetRoot, allowedSlots, assetExtensions, insertAsset, deleteAssetRow, maxAssetBytes: MAX_ASSET_BYTES,
    getAssetSlots: () => assetSlots,
    setAssetSlots: (next) => { assetSlots = next; },
    getEmergence: () => emergenceState,
    setEmergence: (next) => { emergenceState = next; },
    nextTraceId: () => `srv-${++traceCounter}`,
    resolveStageVisuals, portraitSlotFor, saveEmergence, saveDirector, saveGear, getRuntimeVersion: () => runtimeVersion,
    freshRpRuntime: () => ({ emergence: createDefaultWindblumeEmergence(), director: createDirectorState(),
      trust: 0.5, gear: createGearState({}), festival: createFestivalState({ seed: 42 }), duel: createDuelState({ seed: 42 }),
      settlement: null, daily: createDailyRhythmState({ t0: 0 }) }),
    getSideRuntime: () => ({ festival: festivalState, duel: duelState, settlement: lastSettlement, daily: dailyState }),
    syncRpRuntime(world) {
      emergenceState = world.emergence;
      directorState = world.director;
      trustBelief = world.trust;
      gearState = world.gear;
      festivalState = world.festival;
      duelState = world.duel;
      lastSettlement = world.settlement;
      dailyState = world.daily;
    },
    getDirectorState: () => directorState, getTrustBelief: () => trustBelief, getFestivalState: () => festivalState,
    getDuelState: () => duelState, getGearState: () => gearState,
  };

  const life = createLifeController(routeCtx, lifeTestInterval);
  const production = createProductionController({
    routeCtx,
    adapterPath: process.env.P1_IMAGE_ADAPTER || '',
    imageGenerator,
  });
  production.recoverOnBoot();
  function activateProject(idx, id, projects, seed) {
    kvWriteScheduler.flush('activate_project');
    const result=activateRuntime(routeCtx,projectRuntime,idx,id,projects,seed);
    invalidateKvCache(); resetMemorySyncCursors(db);
    runtimeVersion++;
    life.start();
    return result;
  }
  const server = http.createServer(async (request, response) => {
    try {
      markRequestActivity();
      const { method } = request;
      const rawPath = request.url.split(/[?#]/, 1)[0];

      if (method === 'GET' && rawPath.startsWith('/assets/')) {
        return serveAsset(response, rawPath);
      }

      const parsedUrl = new URL(request.url, 'http://127.0.0.1');
      const { pathname } = parsedUrl;

      if (method === 'GET' && pathname.startsWith('/assets/')) {
        return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        response.writeHead(204);
        return response.end();
      }

      if (handlePageRoute({
        method, pathname, rawPath, searchParams: parsedUrl.searchParams, response, staticDir: STATIC,
      })) return;

      if (method === 'GET' && assets.has(pathname)) {
        let [filename, mime] = assets.get(pathname);
        if (pathname === '/') {
          const sp = parsedUrl.searchParams;
          const wantsWorkbench = sp.has('studioCat') || sp.has('mode') || sp.has('preset') ||
            sp.has('actorId') || sp.has('workId') || sp.has('projectId') ||
            sp.has('returnTo') || sp.has('view') || sp.has('tab') || sp.has('rp');
          if (!wantsWorkbench) filename = 'start_here.html';
        }
        const content = filename === 'mondstadt_rpg.html'
          ? renderWorkbenchHtml(STATIC, filename)
          : readFileSync(resolve(STATIC, filename));
        const ctype = mime.startsWith('image/') ? mime : `${mime}; charset=utf-8`;
        response.writeHead(200, { 'Content-Type': ctype });
        return response.end(content);
      }

      if (method === 'GET' && pathname === '/snapshot') {
        return sendJson(response, 200, {
          ok: true,
          ...snapshot(),
          text: observeProjection('text_cli', session),
          config: readConfig(),
          duel: duelSnapshot(),
          textMapping,
          assets: { slots: assetSlots, list: listAssets() }
        });
      }

      if (method === 'POST' && pathname === '/command') {
        const { mappingType = 'rpg_theater', command } = await readBody(request);
        const res = dispatchCommand(session, mappingType, command);
        saveUserData(session);
        return sendJson(response, res.ok ? 200 : 400, { ...res, snapshot: snapshot() });
      }

      if (method === 'POST' && pathname === '/config') {
        const updates = await readBody(request);
        const config = readConfig();
        for (const key of Object.keys(defaultConfig)) {
          if (Object.hasOwn(updates, key)) config[key] = updates[key];
        }
        writeFileSync(configPath, JSON.stringify(config, null, 2));
        return sendJson(response, 200, { ok: true, config });
      }

      if (method === 'POST' && pathname === '/api/duel/action') {
        const { action, wager = 0 } = await readBody(request);
        const res = stepDuelTurn(duelState, { action, wager });
        if (!res.ok) {
          return sendJson(response, 400, { ok: false, code: res.code, duel: duelSnapshot() });
        }

        saveDuel(res.state, res.settlement);
        const duel = duelSnapshot();
        return sendJson(response, 200, {
          ok: true,
          settlement: res.settlement,
          theater: duel.theater,
          duel
        });
      }

      if (method === 'POST' && pathname === '/api/duel/reset') {
        const { seed = 42, rules = {} } = await readBody(request, true);
        const state = applyDuelOptions(createDuelState({ seed }), { rules });
        saveDuel(state, null);
        return sendJson(response, 200, { ok: true, duel: duelSnapshot() });
      }

      if (method === 'POST' && pathname === '/api/duel/rules') {
        const body = await readBody(request);
        const state = applyDuelOptions(duelState, body);
        saveDuel(state, null);
        return sendJson(response, 200, { ok: true, duel: duelSnapshot() });
      }

      if (method === 'GET' && pathname === '/api/festival/state') {
        const viewerId = parsedUrl.searchParams.get('viewerId') || 'player';
        return sendJson(response, 200, festivalSnapshot(viewerId));
      }

      if (method === 'GET' && pathname === '/api/festival/narrative-graph') {
        const actorFilter = parsedUrl.searchParams.get('actorFilter') || 'all';
        return sendJson(response, 200, computeNarrativeDispatchChain(festivalState, { actorFilter }));
      }

      if (method === 'GET' && pathname === '/api/festival/daily') {
        const t = Number(parsedUrl.searchParams.get('t') || 0);
        const snap = snapshotDailyRhythm(dailyState, t);
        const branch = advanceStoryOrGame({
          hasConflict: Boolean(festivalState.facts?.some((f) => f.kind === 'BROKEN_PROMISE')),
          slot: festivalState.commitments?.dusk ? 'dusk' : 'morning',
          trustBelief
        });
        return sendJson(response, 200, { ok: true, snapshot: snap, branch });
      }

      if (method === 'POST' && pathname === '/api/festival/daily/event') {
        const body = await readBody(request);
        const next = applyDailyEvent(dailyState, body);
        saveDaily(next);
        return sendJson(response, 200, { ok: true, snapshot: snapshotDailyRhythm(next, body.t || 0) });
      }

      if (method === 'POST' && pathname === '/api/festival/txt-draft/preview') {
        const body = await readBody(request);
        const draft = parseCasualTxtToDraft(String(body.text ?? ''));
        return sendJson(response, draft.ok ? 200 : 400, draft);
      }

      if (method === 'POST' && pathname === '/api/festival/txt-draft/confirm') {
        const body = await readBody(request);
        const prop = body.proposal;
        if (!prop || !prop.inviteId || !prop.quote) {
          return sendJson(response, 400, { ok: false, code: 'INVALID_PROPOSAL' });
        }
        const invObj = {
          id: String(prop.inviteId),
          title: String(prop.title || prop.quote.slice(0, 18)),
          slot: prop.slot === 'dusk' ? 'dusk' : 'morning',
          visibility: 'public',
          rumor: String(prop.rumor || prop.quote),
          truth: String(prop.quote),
          tags: ['txt_import']
        };
        const tempState = Object.freeze({
          ...festivalState,
          invites: Object.freeze([...festivalState.invites.filter((i) => i.id !== invObj.id), invObj])
        });
        const exp = exportEventSnapshotChunk(tempState, { inviteId: invObj.id });
        const imp = exp.ok ? importEventSnapshotChunk(festivalState, exp.chunk) : exp;
        if (!imp.ok) return sendJson(response, 400, imp);
        saveFestival(imp.state);
        return sendJson(response, 200, { ok: true, inviteId: imp.inviteId, ...festivalSnapshot('player') });
      }

      if (method === 'POST' && pathname === '/api/festival/action') {
        const body = await readBody(request);
        const res = applyFestivalAction(festivalState, body);
        if (!res.ok) {
          return sendJson(response, 400, { ok: false, code: res.code, ...festivalSnapshot(body.actorId || 'player') });
        }
        saveFestival(res.state);
        return sendJson(response, 200, {
          ok: true, settlement: res.settlement, ...festivalSnapshot(body.actorId || 'player')
        });
      }

      if (method === 'POST' && pathname === '/api/festival/actor') {
        const body = await readBody(request);
        const res = configureFestivalActor(festivalState, body);
        if (!res.ok) return sendJson(response, 400, { ok: false, code: res.code });
        saveFestival(res.state);
        return sendJson(response, 200, { ok: true, actor: res.actor, matchedRules: res.matchedRules, ...festivalSnapshot('player') });
      }

      if (method === 'POST' && pathname === '/api/festival/auto-tick') {
        const body = await readBody(request, true);
        const res = stepFestivalAutonomousTick(festivalState, body);
        if (!res.ok) return sendJson(response, 400, { ok: false, code: res.code });
        saveFestival(res.state);
        return sendJson(response, 200, {
          ok: true, autonomousDecision: res.autonomousDecision, settlement: res.settlement, ...festivalSnapshot('player')
        });
      }

      if (method === 'POST' && pathname === '/api/festival/overlay') {
        const body = await readBody(request);
        const result = overlayMatchEvents(festivalState, body.conditions || [], body.opts || {});
        return sendJson(response, 200, result);
      }

      if (method === 'POST' && pathname === '/api/festival/config') {
        const body = await readBody(request);
        const wt = body.witnessThreshold;
        if (!Number.isSafeInteger(wt) || wt < 1 || wt > 20) {
          return sendJson(response, 400, { ok: false, code: 'INVALID_WITNESS_THRESHOLD' });
        }
        const nextConfig = Object.freeze({ ...festivalState.config, witnessThreshold: wt });
        saveFestival(Object.freeze({ ...festivalState, config: nextConfig }));
        return sendJson(response, 200, festivalSnapshot('player'));
      }

      if (method === 'GET' && pathname === '/api/festival/chunk/export') {
        const inviteId = parsedUrl.searchParams.get('inviteId') || '';
        const res = exportEventSnapshotChunk(festivalState, { inviteId });
        return sendJson(response, res.ok ? 200 : 404, res);
      }

      if (method === 'POST' && pathname === '/api/festival/chunk/detach') {
        const body = await readBody(request);
        const res = detachEventFromState(festivalState, { inviteId: body.inviteId });
        if (!res.ok) return sendJson(response, 404, res);
        saveFestival(res.state);
        return sendJson(response, 200, { ok: true, inviteId: res.inviteId, ...festivalSnapshot('player') });
      }

      if (method === 'POST' && pathname === '/api/festival/chunk/import') {
        const body = await readBody(request);
        const res = importEventSnapshotChunk(festivalState, body.chunk);
        if (!res.ok) return sendJson(response, 400, res);
        saveFestival(res.state);
        return sendJson(response, 200, { ok: true, inviteId: res.inviteId, ...festivalSnapshot('player') });
      }

      if (method === 'POST' && pathname === '/api/festival/chunk/merge') {
        const body = await readBody(request);
        const res = mergeEventSnapshots(body.chunks || [], { bundleTitle: body.bundleTitle });
        return sendJson(response, res.ok ? 200 : 400, res);
      }

      if (method === 'POST' && pathname === '/api/festival/chunk/split') {
        const body = await readBody(request);
        const res = splitEventSnapshot(body.bundle);
        return sendJson(response, res.ok ? 200 : 400, res);
      }

      if (method === 'POST' && pathname === '/api/festival/reset') {
        const { seed = 42, config = {} } = await readBody(request, true);
        saveFestival(createFestivalState({ seed, config }));
        return sendJson(response, 200, festivalSnapshot('player'));
      }

      if (method === 'GET' && pathname === '/api/emergence/state') {
        const focusId = parsedUrl.searchParams.get('focusId');
        return sendJson(response, 200, emergenceSnapshot(focusId));
      }

      if (method === 'POST' && pathname === '/api/emergence/tune') {
        const { id, deltaP = 0, deltaRate = 0, setRate = null, focusId = '' } = await readBody(request);
        saveEmergence(injectPotential(emergenceState, { id, deltaP, deltaRate, setRate }));
        return sendJson(response, 200, emergenceSnapshot(focusId));
      }

      if (method === 'POST' && pathname === '/api/emergence/route') {
        const { scope = 'event', id = '*', targetId, deltaP = 20, deltaRate = 0, focusId = '' } = await readBody(request);
        saveEmergence(setChannelRoute(emergenceState, { scope, id, targetId, deltaP, deltaRate }));
        return sendJson(response, 200, emergenceSnapshot(focusId));
      }

      if (method === 'POST' && pathname === '/api/emergence/step') {
        const { ticks = 1, focusId = '' } = await readBody(request, true);
        const step = Math.max(1, Math.min(500, Math.trunc(Number(ticks) || 1)));
        saveEmergence(stepEmergenceToTick(emergenceState, emergenceState.tick + step));
        return sendJson(response, 200, emergenceSnapshot(focusId));
      }

      if (method === 'POST' && pathname === '/api/emergence/reset') {
        saveEmergence(createDefaultWindblumeEmergence());
        return sendJson(response, 200, emergenceSnapshot(''));
      }

      if (method === 'GET' && pathname === '/api/director/state') {
        return sendJson(response, 200, directorSnapshot());
      }

      if (method === 'POST' && pathname === '/api/director/sync') {
        let state = directorState;
        for (const b of emergenceState.bubbles) {
          state = collectSignalFromBubble(state, {
            eventId: b.id,
            stream: b.stream,
            tick: b.tick,
            priority: b.scale === 'macro' ? 5 : 2,
            deadlineTick: b.tick + 20,
            label: b.sourceId + ' → ' + (b.targetId || '风花回响'),
            requires: {},
            effects: { sourceId: b.sourceId, targetId: b.targetId }
          });
        }
        saveDirector(state);
        return sendJson(response, 200, directorSnapshot());
      }

      if (method === 'POST' && pathname === '/api/director/offer') {
        const res = offerNextStorylet(directorState, {
          tick: emergenceState.tick,
          qualities: festivalQualities(),
          stateVersion: festivalState.eventLog.length
        });
        if (!res.ok) {
          return sendJson(response, 200, { ok: false, code: res.code, ...directorSnapshot() });
        }
        saveDirector(res.state);
        return sendJson(response, 200, { ok: true, offer: res.offer, ...directorSnapshot() });
      }

      if (method === 'POST' && pathname === '/api/director/resolve') {
        const { eventId, choice = 'accept' } = await readBody(request);
        const res = resolveOffer(directorState, {
          eventId,
          choice,
          qualities: festivalQualities(),
          stateVersion: festivalState.eventLog.length
        });
        if (!res.ok) {
          return sendJson(response, 400, { ok: false, code: res.code, ...directorSnapshot() });
        }
        saveDirector(res.state);
        return sendJson(response, 200, { ok: true, choice: res.choice, effects: res.effects ?? null, ...directorSnapshot() });
      }

      if (method === 'POST' && pathname === '/api/director/stag-hunt') {
        const { playerAction, partnerAction = 'cooperate', outcome = null } = await readBody(request);
        let round;
        try {
          round = evaluateStagHuntRound(playerAction, partnerAction);
        } catch {
          return sendJson(response, 400, { ok: false, code: 'INVALID_STAG_HUNT_ACTION' });
        }
        const derivedOutcome = outcome ?? (partnerAction === 'cooperate' ? 'promise_kept' : 'promise_broken');
        const nextBelief = updateTrustBelief(trustBelief, derivedOutcome);
        saveDirector(directorState, nextBelief);
        return sendJson(response, 200, { ok: true, round, trustBelief: nextBelief, derivedOutcome });
      }

      if (method === 'POST' && pathname === '/api/director/proposition') {
        const { rawText = '', facts = {} } = await readBody(request);
        return sendJson(response, 200, {
          ok: true,
          candidate: extractCandidateProposition(rawText),
          evaluation: evaluatePropositionChain({ facts })
        });
      }

      const systemCtx = { ...routeCtx, activateProject };
      const sysDbProjHandled = await handleSystemRoute({ method, pathname, request, response, ctx: systemCtx });
      if (sysDbProjHandled) return;

      if (pathname === '/api/life') return await life.handle(method, request, response);
      const rpHandled = await life.duringTurn(() => handleRpRoute({ method, pathname, request, response, ctx: routeCtx }));
      if (rpHandled) return;

      if (pathname === '/api/art/generate') return await generateArt(request,response,routeCtx);
      const productionHandled = await production.handle({ method, pathname, request, response });
      if (productionHandled) return;
      if (await handleRenderOutputRoute({ method, pathname, request, response, ctx: routeCtx })) return;
      if (await handlePluginSlotRoute({ method, pathname, request, response, ctx: routeCtx })) return;
      if (pathname === '/api/board' || pathname === '/api/works') {
        return await handleBoard({method,request,response,ctx:routeCtx,independent:pathname === '/api/works'});
      }
      if (pathname === '/api/gallery') return await handleGallery({method,request,response,ctx:routeCtx});
      if (pathname === '/api/oc/memory-recall') return await handleMemoryRecall({method,request,response,ctx:routeCtx});
      if (pathname === '/api/oc/persona' || pathname === '/api/oc/persona/plan' || pathname === '/api/oc/persona/apply') {
        return await handlePersona({method,pathname,request,response,ctx:routeCtx});
      }
      if (pathname === '/api/story/style') return await handleStyle({method,request,response,ctx:routeCtx});
      const styleHandled = await handleStyleRoute({ method, pathname, request, response, ctx: routeCtx });
      if (styleHandled) return;
      const prefHandled = await handlePreferences({ method, pathname, request, response, ctx: routeCtx });
      if (prefHandled) return;
      if (pathname.startsWith('/api/subject') || pathname.startsWith('/api/terra-atlas/')) {
        return await handleSubjects({ method, pathname, request, response, ctx: routeCtx });
      }
      if (await handleAssetImportRoute({ method, pathname, request, response, ctx: routeCtx })) return;
      const assetHandled = await handleAssetRoute({ method, pathname, request, response, ctx: routeCtx });
      if (assetHandled) return;

      const studioHandled = await handleStudioRoute({ method, pathname, request, response, ctx: routeCtx });
      if (studioHandled) return;

      const wmHandled = await handleWorldModelRoute({ method, pathname, request, response, ctx: routeCtx });
      if (wmHandled) return;
      const ocStoryHandled = await handleOcStoryRoute({ method, pathname, request, response, ctx: routeCtx });
      if (ocStoryHandled) return;
      if (await handleStreamRoute({ method, pathname, request, response, ctx: routeCtx })) return;
      if (await handleStoryAxisRoute({ method, pathname, request, response, ctx: routeCtx })) return;
      if (await handleQualityReviewRoute({ method, pathname, request, response, ctx: routeCtx })) return;

      const sysHandled = await handleSystemRoute({ method, pathname, request, response, ctx: systemCtx });
      if (sysHandled) return;

      if (method === 'POST' && pathname === '/api/text-mapping') {
        const updates = await readBody(request);
        const next = mergeTextMapping(textMapping, updates);
        if (!next) {
          return sendJson(response, 400, { ok: false, code: 'INVALID_TEXT_MAPPING' });
        }
        setKv('text_mapping', next);
        textMapping = next;
        return sendJson(response, 200, { ok: true, textMapping, duel: duelSnapshot() });
      }

      const opsHandled = await handleOpsRoute({ method, pathname, request, response, ctx: routeCtx });
      if (opsHandled) return;

      return sendJson(response, 404, { ok: false, code: 'NOT_FOUND' });
    } catch (error) {
      if (error instanceof RangeError && error.message === 'BODY_TOO_LARGE') {
        return sendJson(response, 413, { ok: false, code: 'BODY_TOO_LARGE' });
      }
      const invalid = error instanceof SyntaxError;
      diag.record({
        level: invalid ? 'warn' : 'error',
        scope: 'http',
        traceId: String(request.headers?.['x-trace-id'] || `srv-${++traceCounter}`),
        code: invalid ? 'INVALID_JSON' : 'INTERNAL_ERROR',
        message: `${request.method} ${String(request.url || '').split(/[?#]/, 1)[0]}: ${error?.message ?? error}`,
      });
      return sendJson(response, invalid ? 400 : 500, {
        ok: false,
        code: invalid ? 'INVALID_JSON' : 'INTERNAL_ERROR'
      });
    }
  });

  let stopPromise;
  let memoryBackfill = null;
  let memoryBackfillStarted = false;

  return {
    start(port = 0, host = '127.0.0.1') {
      return new Promise((resolveStart, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          life.start();
          if (memoryBackfillStarted === false) {
            memoryBackfillStarted = true;
            memoryBackfill = scheduleMemoryBackfill(db, {
              delayMs: 25, dbPath, onComplete: () => { postBackfillCp.schedule(); },
            });
          }
          resolveStart({ port: server.address().port, host });
        });
      });
    },
    waitForRecallWarmup: () => (memoryBackfill ? memoryBackfill.wait() : Promise.resolve(null)),
    rebuildMemoryIndex: (opts) => rebuildMemoryStoreAsync(db, { dbPath, ...(opts || {}) }),
    stop() {
      if (stopPromise) return stopPromise;
      memoryBackfill?.cancel();
      const cleanupPromise = memoryBackfill?.wait() || null;
      stopWalTimer();
      integrityQc.stop();
      life.stop();
      stopPromise = new Promise((resolveStop, reject) => {
        function finish(error) {
          const closeDb = () => {
            try {
              kvWriteScheduler.stop();
              try {
                checkpointSqlite(db, 'TRUNCATE');
              } catch {
                // Best effort: a failed checkpoint must not block close.
              }
              db.close();
            } catch (closeError) {
              return reject(error ?? closeError);
            }
            if (error) return reject(error);
            resolveStop();
          };
          if (cleanupPromise) { cleanupPromise.finally(closeDb); return; }
          closeDb();
        }

        if (!server.listening) return finish();
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.close(finish);
      });
      return stopPromise;
    },
    getSession: () => session
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createMondstadtRpgServer();
  const { port } = await server.start(Number(process.env.PORT || 18921));
  console.log(`MONDSTADT_RPG_READY http://127.0.0.1:${port}/`);
}
