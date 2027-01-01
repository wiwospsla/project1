import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMondstadtSession, observeProjection, dispatchCommand } from '../shell/mondstadt_session.mjs';
import {
  createDuelState,
  DEFAULT_TEXT_MAPPING,
  stepDuelTurn,
  computeDuelHash,
  projectDuelTheater,
  applyDuelOptions
} from '../core/duel_layer_b.mjs';
import {
  createFestivalState,
  applyFestivalAction,
  computeFestivalHash,
  projectFestivalView,
  overlayMatchEvents,
  configureFestivalActor,
  stepFestivalAutonomousTick,
  exportEventSnapshotChunk,
  detachEventFromState,
  importEventSnapshotChunk,
  mergeEventSnapshots,
  splitEventSnapshot,
  computeNarrativeDispatchChain
} from '../core/festival_kernel.mjs';
import {
  createDefaultWindblumeEmergence,
  injectPotential,
  setChannelRoute,
  stepEmergenceToTick,
  computeEmergenceHash,
  projectBubbleLanes
} from '../core/emergence_engine.mjs';
import {
  createDirectorState,
  collectSignalFromBubble,
  offerNextStorylet,
  resolveOffer,
  evaluateStagHuntRound,
  updateTrustBelief,
  extractCandidateProposition,
  evaluatePropositionChain
} from '../core/event_director.mjs';
import {
  createDailyRhythmState,
  applyDailyEvent,
  snapshotDailyRhythm,
  advanceStoryOrGame,
  parseCasualTxtToDraft
} from '../core/slice_of_life.mjs';
import { DEFAULT_NPCS } from '../core/rp_engine.mjs';
import { handleOpsRoute } from './routes/ops_routes.mjs';
import { handleWorldModelRoute } from './routes/world_model_routes.mjs';
import { artHandler } from './routes/art_routes.mjs';
import { createProductionController } from './routes/production_routes.mjs';
import { handleBoard } from './routes/board_routes.mjs';
import { createProjectRuntime } from '../infrastructure/project_runtime.mjs';
import { activateRuntime } from './routes/project_activation.mjs';
import { handleGallery, handleMemoryRecall } from './routes/gallery_routes.mjs';
import { mediaAt, mediaKey } from '../core/subject_index.mjs';
import { handleStyle, handlePreferences } from './routes/story_style.mjs';
import { handleStyleRoute } from './routes/style_routes.mjs';
import { handleSubjects } from './routes/subject_routes.mjs';
import { handleAssetRoute } from './routes/asset_routes.mjs';
import { handleStudioRoute } from './routes/studio_routes.mjs';
import { createLifeController } from './routes/life_routes.mjs';
import { handleRpRoute } from './routes/rp_routes.mjs';
import { handleOcStoryRoute } from './routes/oc_story_routes.mjs';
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
import { createFullBackupStore } from '../infrastructure/full_backup_store.mjs';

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

const assets = new Map([
  ['/', ['mondstadt_rpg.html', 'text/html']],
  ['/index.html', ['mondstadt_rpg.html', 'text/html']],
  ['/mondstadt_rpg.css', ['mondstadt_rpg.css', 'text/css']],
  ['/night_bg.css', ['night_bg.css', 'text/css']],
  ['/mondstadt_rpg.js', ['mondstadt_rpg.js', 'application/javascript']],
  ['/oc_lab.css', ['oc_lab.css', 'text/css']],
  ['/oc_lab.js', ['oc_lab.js', 'application/javascript']],
  ['/stage_compositor.js', ['stage_compositor.js', 'application/javascript']],
  ['/stage_audio.js', ['stage_audio.js', 'application/javascript']],
  ['/asset_pool.js', ['asset_pool.js', 'application/javascript']],
  ['/studio_store.js', ['studio_store.js', 'application/javascript']],
  ['/studio_shell.css', ['studio_shell.css', 'text/css']],
  ['/studio_shell.js', ['studio_shell.js', 'application/javascript']],
  ['/start', ['start_here.html','text/html']],
  ['/rp', ['mondstadt_rpg.html', 'text/html']],
  ['/workbench', ['mondstadt_rpg.html', 'text/html']],
  ['/start_here.js', ['start_here.js','application/javascript']],
  ['/start_here.css', ['start_here.css','text/css']],
  ['/art_assist.js', ['art_assist.js','application/javascript']],
  ['/art_assist.css', ['art_assist.css','text/css']],
  ['/production_assistant.js', ['production_assistant.js','application/javascript']],
  ['/production_assistant.css', ['production_assistant.css','text/css']],
  ['/awei.png', ['awei.png','image/png']],
  ['/director', ['director.html','text/html']],
  ['/director.css', ['director.css','text/css']],
  ['/director.js', ['director.js','application/javascript']],
  ['/core/direction.mjs', ['../../core/direction.mjs','application/javascript']],
  ['/core/film_export.mjs', ['../../core/film_export.mjs','application/javascript']],
  ['/oc-gallery', ['oc_gallery.html','text/html']],
  ['/oc_gallery.css', ['oc_gallery.css','text/css']],
  ['/oc_gallery.js', ['oc_gallery.js','application/javascript']],
  ['/style_pack_panel.css', ['style_pack_panel.css', 'text/css']],
  ['/style_pack_panel.js', ['style_pack_panel.js', 'application/javascript']],
  ['/story_compass.js', ['story_compass.js', 'application/javascript']],
  ['/story_compass.css', ['story_compass.css', 'text/css']],
  ['/subject_panel.js', ['subject_panel.js', 'application/javascript']], ['/subject_panel.css', ['subject_panel.css', 'text/css']],
  ['/terra_atlas_panel.js', ['terra_atlas_panel.js', 'application/javascript']],
  ['/terra_atlas_panel.css', ['terra_atlas_panel.css', 'text/css']],
  ['/life_panel.js', ['life_panel.js', 'application/javascript']],
  ['/life_panel.css', ['life_panel.css', 'text/css']],
  ['/studio_shell_panels.js', ['studio_shell_panels.js', 'application/javascript']],
  ['/story_graph_vendor.js', ['story_graph_vendor.js', 'application/javascript']],
  ['/panel_registry.js', ['panel_registry.js', 'application/javascript']],
  ['/context_inspector.js', ['context_inspector.js', 'application/javascript']],
  ['/intent_front_door.js', ['intent_front_door.js', 'application/javascript']],
  ['/puppet_stage.js', ['puppet_stage.js', 'application/javascript']],
  ['/style_tokens_client.js', ['style_tokens_client.js', 'application/javascript']],
  ['/core/keyframe_engine.mjs', ['../../core/keyframe_engine.mjs', 'application/javascript']],
  ['/core/render_arbiter.mjs', ['../../core/render_arbiter.mjs', 'application/javascript']],
  ['/vendor/animejs/anime.umd.min.js', ['vendor/animejs/anime.umd.min.js', 'application/javascript']],
  ['/vendor/animejs/LICENSE.md', ['vendor/animejs/LICENSE.md', 'text/plain']],
  ['/vendor/vttjs/vtt.min.js', ['vendor/vttjs/vtt.min.js', 'application/javascript']],
  ['/vendor/vttjs/LICENSE', ['vendor/vttjs/LICENSE', 'text/plain']],
  ['/vendor/cytoscape/cytoscape.min.js', ['vendor/cytoscape/cytoscape.min.js', 'application/javascript']],
  ['/vendor/cytoscape/LICENSE', ['vendor/cytoscape/LICENSE', 'text/plain']],
  ['/vendor/dagre/dagre.min.js', ['vendor/dagre/dagre.min.js', 'application/javascript']],
  ['/vendor/dagre/LICENSE', ['vendor/dagre/LICENSE', 'text/plain']],
  ['/vendor/minisearch/minisearch.min.js', ['vendor/minisearch/minisearch.min.js', 'application/javascript']],
  ['/vendor/minisearch/LICENSE', ['vendor/minisearch/LICENSE', 'text/plain']],
  ['/vendor/fflate/fflate.min.js', ['vendor/fflate/fflate.min.js', 'application/javascript']],
  ['/vendor/fflate/LICENSE', ['vendor/fflate/LICENSE', 'text/plain']],
  ['/vendor/wavesurfer/wavesurfer.min.js', ['vendor/wavesurfer/wavesurfer.min.js', 'application/javascript']],
  ['/vendor/wavesurfer/regions.min.js', ['vendor/wavesurfer/regions.min.js', 'application/javascript']],
  ['/vendor/wavesurfer/LICENSE', ['vendor/wavesurfer/LICENSE', 'text/plain']],
  ['/vendor/story-grammar/story-grammar.bundle.js', ['vendor/story-grammar/story-grammar.bundle.js', 'application/javascript']],
  ['/vendor/story-grammar/LICENSE', ['vendor/story-grammar/LICENSE', 'text/plain']],
  ['/vendor/xstate/xstate.esm.js', ['vendor/xstate/xstate.esm.js', 'application/javascript']],
  ['/vendor/xstate/LICENSE', ['vendor/xstate/LICENSE', 'text/plain']],
  ...['xstate-actors', 'raise-effbee0c', 'StateMachine-ae06a22b', 'assign-1f0d7720', 'log-6a5e50a8', 'xstate-dev']
    .map((n) => [`/vendor/xstate/${n}.esm.js`, [`vendor/xstate/${n}.esm.js`, 'application/javascript']])
]);

const assetExtensions = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['audio/mpeg', '.mp3'],
  ['audio/ogg', '.ogg'],
  ['audio/wav', '.wav']
]);

const assetMimes = new Map([...assetExtensions].map(([mime, ext]) => [ext, mime]));
const ACTOR_SLOT_MAP = Object.freeze({
  '温迪': 'actor_venti',
  '迪卢克': 'actor_diluc',
  '琴': 'actor_jean',
  '芙萝拉': 'actor_flora',
  '安柏': 'actor_amber',
  '旅者': 'actor_traveler',
  Technoblade: 'actor_technoblade',
  Philza: 'actor_philza',
  Tommy: 'actor_tommy',
  Ranboo: 'actor_ranboo',
  Dream: 'actor_dream',
});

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
  walOptions = {}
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

  const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const upsertKv = db.prepare(`
    INSERT INTO rp_kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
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
    const row = selectKv.get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  const rpDomains = new Set(['duel_state', 'last_settlement', 'festival_state', 'daily_rhythm_state',
    'rp_mainline_state', 'world_sim_plus_state', 'oc_mind_graph_state', 'story_process_state',
    'unified_studio_state', 'emergence_state', 'director_state', 'director_trust', 'gear_bus_state',
    'author_preferences_v1', 'rp_projects_index']);
  let runtimeVersion = 0;
  function setKv(key, obj) {
    const raw = JSON.stringify(obj);
    const bytes = raw === undefined ? 0 : Buffer.byteLength(raw, 'utf8');
    if (bytes > kvWarnBytes) {
      kvOversizedMap.set(key, bytes);
      const safeKey = String(key);
      walLogWarn(`[KV_SIZE_ALERT] key=${safeKey} bytes=${bytes} limitBytes=${kvWarnBytes}`);
    } else {
      kvOversizedMap.delete(key);
    }
    upsertKv.run(key, raw);
    if (rpDomains.has(key)) {
      runtimeVersion++;
      upsertKv.run('rp_undo_revision', 'null');
    }
    walWritesSinceCheckpoint += 1;
    if (walWritesSinceCheckpoint >= walCheckpointWrites) {
      walWritesSinceCheckpoint = 0;
      runAutoCheckpoint('writes');
    }
  }

  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      callback();
      db.exec('COMMIT;');
    } catch (error) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // SQLite may have already rolled back the transaction.
      }
      throw error;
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

  function healthReport() {
    let integrity = 'unknown';
    let tables = 0;
    try {
      integrity = String(Object.values(db.prepare('PRAGMA quick_check').get())[0]);
      tables = Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get().n);
    } catch (error) {
      integrity = `error: ${String(error?.message ?? error).slice(0, 120)}`;
    }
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
    const result=activateRuntime(routeCtx,projectRuntime,idx,id,projects,seed);
    runtimeVersion++;
    life.start();
    return result;
  }
  const server = http.createServer(async (request, response) => {
    try {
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

      if (
        method === 'GET' && (
          pathname === '/story-map' || pathname === '/story_map' ||
          pathname === '/story-graph' || pathname === '/storymap' || pathname === '/starmap'
        )
      ) {
        const next = new URLSearchParams(parsedUrl.searchParams);
        if (!next.get('studioCat')) next.set('studioCat', 'story_process');
        const rawReturnTo = next.get('returnTo') || '';
        const isSafeLocal = (value) => typeof value === 'string'
          && value.startsWith('/')
          && !value.startsWith('//')
          && !value.startsWith('/\\')
          && !/[\r\n]/.test(value);
        if (rawReturnTo && !isSafeLocal(rawReturnTo)) {
          next.delete('returnTo');
        }
        response.writeHead(302, { Location: `/?${next.toString()}` });
        return response.end();
      }

      if (method === 'GET' && assets.has(pathname)) {
        let [filename, mime] = assets.get(pathname);
        if (pathname === '/') {
          const sp = parsedUrl.searchParams;
          const wantsWorkbench = sp.has('studioCat') || sp.has('mode') || sp.has('preset') ||
            sp.has('actorId') || sp.has('workId') || sp.has('projectId') ||
            sp.has('returnTo') || sp.has('view') || sp.has('tab') || sp.has('rp');
          if (!wantsWorkbench) {
            filename = 'start_here.html';
          }
        }
        const filePath = resolve(STATIC, filename);
        const content = filename === 'mondstadt_rpg.html'
          ? readFileSync(filePath, 'utf8').replace('<!-- P1_SUBJECT_PANEL -->',
            '<link rel="stylesheet" href="./subject_panel.css"><script type="module" src="./subject_panel.js"></script>' +
            '<link rel="stylesheet" href="./story_compass.css"><script type="module" src="./story_compass.js"></script>' +
            '<link rel="stylesheet" href="./art_assist.css"><script type="module" src="./art_assist.js"></script>' +
            '<link rel="stylesheet" href="./production_assistant.css"><script type="module" src="./production_assistant.js"></script>' +
            '<link rel="stylesheet" href="./oc_gallery.css"><link rel="stylesheet" href="./style_pack_panel.css">' +
            '<script type="module" src="./oc_gallery.js"></script>')
          : readFileSync(filePath);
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
      if (pathname === '/api/board' || pathname === '/api/works') {
        return await handleBoard({method,request,response,ctx:routeCtx,independent:pathname === '/api/works'});
      }
      if (pathname === '/api/gallery') return await handleGallery({method,request,response,ctx:routeCtx});
      if (pathname === '/api/oc/memory-recall') return await handleMemoryRecall({method,request,response,ctx:routeCtx});
      if (pathname === '/api/story/style') return await handleStyle({method,request,response,ctx:routeCtx});
      const styleHandled = await handleStyleRoute({ method, pathname, request, response, ctx: routeCtx });
      if (styleHandled) return;
      const prefHandled = await handlePreferences({ method, pathname, request, response, ctx: routeCtx });
      if (prefHandled) return;
      if (pathname.startsWith('/api/subject') || pathname.startsWith('/api/terra-atlas/')) {
        return await handleSubjects({ method, pathname, request, response, ctx: routeCtx });
      }
      const assetHandled = await handleAssetRoute({ method, pathname, request, response, ctx: routeCtx });
      if (assetHandled) return;

      const studioHandled = await handleStudioRoute({ method, pathname, request, response, ctx: routeCtx });
      if (studioHandled) return;

      const wmHandled = await handleWorldModelRoute({ method, pathname, request, response, ctx: routeCtx });
      if (wmHandled) return;
      const ocStoryHandled = await handleOcStoryRoute({ method, pathname, request, response, ctx: routeCtx });
      if (ocStoryHandled) return;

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

  return {
    start(port = 0, host = '127.0.0.1') {
      return new Promise((resolveStart, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          life.start();
          resolveStart({ port: server.address().port, host });
        });
      });
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopWalTimer();
      life.stop();
      stopPromise = new Promise((resolveStop, reject) => {
        function finish(error) {
          try {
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
