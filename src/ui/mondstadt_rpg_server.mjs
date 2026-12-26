import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { compileSemanticScript, runSemanticScene } from '../core/rpgmaker_plus.mjs';
import {
  DEFAULT_LOCATIONS,
  DEFAULT_NPCS,
  createRpWorldState,
  retrieveActiveLore,
  buildRpPrompt,
  parseRpTurnOutput,
  synthesizeLocalFallbackTurn,
  applyRpTurn,
} from '../core/rp_engine.mjs';
import {
  createDefaultWorldSim,
  injectTextIntoSim,
  stepWorldSim,
  projectNodeFocus,
  parseTextToCausalPatch,
  encodeHierarchy,
  projectFunctionalProxy,
} from '../core/world_sim_plus.mjs';
import { predictHierarchy } from '../core/timescale_engine.mjs';
import { applyMacroConstraints } from '../core/oc_mind_engine.mjs';
import { routeResidualToWake } from '../core/emergence_engine.mjs';
import { safeResolveAssetPath, redactSecrets } from '../infrastructure/security_guards.mjs';
import {
  createStoryProcessState,
  setSyuzhetMode,
  upsertForeshadow,
  updateCharacterBdi,
  addAuthorOverride,
  auditStoryProcess,
  compileStorySteeringBlock,
} from '../core/story_process.mjs';
import {
  buildLiveStageUi,
  buildSceneBackdropSvg,
  buildPortraitSvg,
} from '../core/live_ui_schema.mjs';
import {
  DSMP_LOCATIONS,
  DSMP_NPCS,
  DSMP_PHASES,
  createDsmpRpState,
  createDsmpSimNodes,
} from '../core/presets.mjs';
import {
  WINDOW_SKINS,
  buildDatabaseFromRp,
  applyDatabasePatch,
} from '../core/rm_database.mjs';
import {
  createGearState,
  findActiveEventPage,
  makeSelfSwitchKey,
  runGearBusTurn,
} from '../core/gear_bus.mjs';
import { createEventWorld as createRpgEventWorld } from '../core/rpgmaker_events.mjs';
import {
  createDefaultOcGraph,
  propagatePulse,
  previewThreeFutures,
  applyOcGraphEdit,
  summarizeOcGraphForSteering,
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
  OC_TEXT_CATEGORIES,
} from '../core/oc_mind_engine.mjs';
import {
  createEmptyStudioState,
  buildStudioSnapshot,
  applyStudioAction,
} from '../core/unified_studio_store.mjs';
import {
  compileStudioSteeringForRp,
  syncRpTurnIntoStudio,
} from '../core/studio_rp_bridge.mjs';
import { buildCanonicalActorProjection } from '../core/canonical_projection.mjs';
import { buildDispatchDraft } from '../core/material_dispatcher.mjs';
import { sniffImageDimensions, validateImageDimensions } from '../core/render_arbiter.mjs';
import { computeContentKey, findDuplicateAsset, buildAssetIndex, planOrphanGc } from '../core/asset_pipeline.mjs';
import { callStructuredLlm } from '../infrastructure/llm_gateway.mjs';
import { createDiagnostics } from '../infrastructure/diagnostics.mjs';
import { parseAssetDataUrl, buildAssetAudit } from '../infrastructure/asset_storage.mjs';
import { checkpointSqlite, backupSqlite, listSqliteBackups } from '../infrastructure/sqlite_ops.mjs';
import { createHistory, normalizeHistory, recordHistoryStep, stepUndo, stepRedo } from '../core/sharded_history.mjs';

const FILE = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(FILE), '..', '..');
const STATIC = join(dirname(FILE), 'static');
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;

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
  ['/mondstadt_rpg.js', ['mondstadt_rpg.js', 'application/javascript']],
  ['/oc_lab.css', ['oc_lab.css', 'text/css']],
  ['/oc_lab.js', ['oc_lab.js', 'application/javascript']],
  ['/stage_compositor.js', ['stage_compositor.js', 'application/javascript']],
  ['/stage_audio.js', ['stage_audio.js', 'application/javascript']],
  ['/asset_pool.js', ['asset_pool.js', 'application/javascript']],
  ['/studio_store.js', ['studio_store.js', 'application/javascript']],
  ['/studio_shell.css', ['studio_shell.css', 'text/css']],
  ['/studio_shell.js', ['studio_shell.js', 'application/javascript']],
  ['/studio_shell_panels.js', ['studio_shell_panels.js', 'application/javascript']],
  ['/panel_registry.js', ['panel_registry.js', 'application/javascript']],
  ['/core/keyframe_engine.mjs', ['../../core/keyframe_engine.mjs', 'application/javascript']],
  ['/core/render_arbiter.mjs', ['../../core/render_arbiter.mjs', 'application/javascript']]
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

// ---- Phase C world-model helpers (pure; they read existing KV state only and never allocate a new ledger). ----
const WM_POV_KINDS = new Set(['macro', 'ally', 'rival']);

function wmPov(body) {
  const raw = body?.knowledgeCutoff;
  const cutoff = Number(raw);
  // Fail closed: a supplied but invalid cutoff blocks every fact (first tick is >= 0).
  const knowledgeCutoff = raw === undefined || raw === null ? Infinity : (Number.isFinite(cutoff) ? cutoff : -1);
  const ids = Array.isArray(body?.perceivedIds) ? body.perceivedIds.filter((s) => typeof s === 'string') : [];
  return {
    kind: WM_POV_KINDS.has(body?.povKind) ? body.povKind : 'macro',
    perceivedIds: ids.slice(0, 64),
    knowledgeCutoff,
  };
}

function wmAction(patch, body) {
  const edge = patch?.edges?.[0];
  const ek = edge?.kind || patch?.node?.tags?.[0] || 'tensions';
  const w = Number(edge?.weight) || 12;
  const derivedT = (ek === 'terminates' || ek === 'supports') ? -w : w;
  const num = (v, d) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? d : Number(v));
  const kind = typeof body?.kind === 'string' && body.kind ? body.kind : (patch?.node?.kind === 'institution' ? 'policy' : 'event');
  return {
    kind,
    deltaTension: num(body?.deltaTension, patch ? derivedT : 0),
    deltaOrder: num(body?.deltaOrder, 0),
    delayTicks: num(body?.delayTicks, 10),
  };
}

// Honest horizon report: the engine clamps ticks to 1..100 and silently ignores impulses that land past the horizon.
function wmHorizon(rawTicks, defaultTicks, action, pred) {
  const requested = Number(rawTicks) || defaultTicks;
  const ticks = Number.isFinite(Number(pred?.ticks)) ? pred.ticks : Math.max(1, Math.min(100, Math.trunc(requested)));
  const delayTicks = Math.max(0, Math.trunc(Number(action?.delayTicks) || 0));
  const isPolicy = action?.kind === 'policy';
  const firstImpulseTick = delayTicks + 1;
  const reboundTick = isPolicy ? firstImpulseTick + 10 : null;
  const delayExceedsHorizon = delayTicks >= ticks;
  const reboundBeyondHorizon = isPolicy && !delayExceedsHorizon && reboundTick > ticks;
  const notes = [];
  if (Math.trunc(requested) !== ticks) notes.push(`requested ticks ${Math.trunc(requested)} clamped to horizon ${ticks}`);
  if (delayExceedsHorizon) {
    notes.push(`delayTicks ${delayTicks} >= horizon ${ticks}: the action never fires inside this preview; no effect is shown`);
  } else if (reboundBeyondHorizon) {
    notes.push(`policy backlash is scheduled at tick ${reboundTick} > horizon ${ticks}: the rebound is not visible in this preview`);
  }
  return {
    requestedTicks: Math.trunc(requested), ticks, delayTicks, firstImpulseTick, reboundTick,
    delayExceedsHorizon, reboundBeyondHorizon, note: notes.join('; '),
  };
}

// Honest wake mapping: separates residual hot ids that matched emergence hotNodes from ids woken through fallback.
function wmWakeMapping(state, residuals, wake, threshold, fallbackNodeIds) {
  const hotNodes = state?.hotNodes;
  if (!hotNodes) return { matchedIds: [], fallbackIds: [], note: 'no emergence hotNodes state; nothing was woken' };
  const peak = new Map();
  for (const r of Array.isArray(residuals) ? residuals : []) {
    const id = typeof r?.nodeId === 'string' && r.nodeId.length ? r.nodeId : '*';
    const v = Number(r?.residual);
    if (Number.isFinite(v)) peak.set(id, Math.max(peak.get(id) ?? 0, v));
  }
  const hot = [...peak.keys()].filter((id) => peak.get(id) >= threshold);
  const matched = hot.filter((id) => id !== '*' && Object.hasOwn(hotNodes, id));
  const unmatched = hot.filter((id) => !matched.includes(id));
  const woken = Array.isArray(wake?.wokenNodeIds) ? wake.wokenNodeIds : [];
  const fallbackIds = unmatched.length ? woken.filter((id) => !matched.includes(id)) : [];
  const note = !unmatched.length
    ? 'all hot residual ids matched emergence hotNodes directly'
    : `${unmatched.length} hot residual id(s) [${unmatched.join(',')}] are not emergence hotNodes ids; `
      + `woke fallback ids [${fallbackIds.join(',')}] from [${fallbackNodeIds.join(',')}] instead, not the sim nodes themselves`;
  return { matchedIds: matched.sort(), fallbackIds, note };
}

function wmMacroState(pred) {
  const f = pred?.finalMacro || {};
  return { macroTension: f.tension, macroOrder: f.order, macroStress: f.stress };
}

function wmDecodePrompt(sim, proxy, pov) {
  const seen = new Set(pov.perceivedIds);
  const hidden = proxy.cutoffBlocked || proxy.mode === 'summary';
  const focus = hidden ? null : projectNodeFocus(sim, proxy.nodeId);
  if (focus?.ok) {
    const nbrs = [...focus.incoming.map((e) => e.from), ...focus.outgoing.map((e) => e.to)];
    const open = nbrs.every((id) => {
      if (projectFunctionalProxy(sim, id, pov).cutoffBlocked) return false;
      return seen.size === 0 || seen.has(id);
    });
    if (open) return focus.compactPrompt;
  }
  const head = `【POV(${pov.kind}) 局部叙述 · 第 ${sim.tick} 拍】`;
  const body = hidden ? '一个观察者无从详知的节点。' : `角色=${proxy.qualitativeRole} | 阻力/影响=${proxy.resistanceOrImpact}`;
  return `${head}\n${body}\n${proxy.summary}\n请以克制的上帝视角写 120 字左右的局势描述，不得补写未提供的事实。`;
}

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
  sessionOptions = {}
} = {}) {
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

  function setKv(key, obj) {
    upsertKv.run(key, JSON.stringify(obj));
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
    const preset = presetHint || (getKv('rp_mainline_state')?.preset === 'windblume' ? 'windblume' : 'dsmp_s2');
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

  function resolveStageVisuals(rpState, liveUi, speaker = '') {
    const cleanSpk = String(speaker || '').split(/[·\s]/)[0].trim();
    const who = (cleanSpk && cleanSpk !== '叙述者') ? cleanSpk : (liveUi.companion || rpState.companion || '温迪');
    const relList = Object.values(rpState?.relationships || {});
    const matchedActor = relList.find((n) => n?.name === who);
    const mood = matchedActor?.mood || liveUi.mood || '平静';
    const slotKey = ACTOR_SLOT_MAP[who] || `actor_${who.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const customPortrait = assetSlots[slotKey]?.url || assetSlots.portrait?.url || null;
    const customBg = assetSlots.bg?.url || null;
    const customAvatar = assetSlots.avatar?.url || assetSlots.actor_traveler?.url || null;
    return {
      backdrop: customBg || buildSceneBackdropSvg(rpState.scene, rpState.slot),
      portrait: customPortrait || buildPortraitSvg(who, mood),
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

  function uploadAsset(response, body) {
    let { slot, filename, mime, dataBase64, dataUrl } = body;
    // Support unified dataUrl payloads (e.g. from FileReader.readAsDataURL) as well as raw mime/dataBase64.
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
      const m = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return sendJson(response, 400, { ok: false, code: 'INVALID_DATA_URL' });
      mime = m[1].trim().toLowerCase();
      dataBase64 = m[2];
    }
    const ext = assetExtensions.get(mime);
    if (!ext) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_MIME' });
    }
    // Allow dynamic cube frame slots ("frame_<safeId>") so uploaded bundle frames do not overwrite 'bg'.
    const isDynamicFrameSlot = typeof slot === 'string' && /^frame_[a-zA-Z0-9_-]{1,64}$/.test(slot);
    if (!allowedSlots.has(slot) && !isDynamicFrameSlot) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
    }
    if (typeof dataBase64 !== 'string' || !dataBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_BASE64' });
    }

    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length || bytes.toString('base64') !== dataBase64) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_BASE64' });
    }
    if (bytes.length > MAX_ASSET_BYTES) {
      return sendJson(response, 400, { ok: false, code: 'ASSET_TOO_LARGE' });
    }
    // Compression-bomb guard: reject oversized image headers (e.g. 16000x16000 PNG) before saving.
    let imgMeta = null;
    if (mime.startsWith('image/')) {
      const dims = sniffImageDimensions(bytes);
      if (dims) {
        const check = validateImageDimensions(dims);
        if (!check.ok) return sendJson(response, 400, { ok: false, ...check });
        imgMeta = { width: check.width, height: check.height, decodedBytes: check.decodedBytes };
      }
    }

    // Content-addressed deduplication (SHA-256 prefix + pure contentKey fallback).
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24);
    const contentKey = computeContentKey(bytes);
    const metaMap = getKv('asset_meta_map', {});
    const existingList = listAssets().map((a) => ({
      ...a,
      contentHash: metaMap[a.assetId]?.sha256 || metaMap[a.assetId]?.contentKey || '',
    }));
    const dup = findDuplicateAsset(existingList, sha256, mime);
    const name = typeof filename === 'string' ? basename(filename.replace(/\\/g, '/')).replace(/\0/g, '') : '';
    if (dup) {
      const nextSlotsDup = {
        ...assetSlots,
        [slot]: { assetId: dup.assetId, filename: name || dup.filename, mime, url: dup.url },
      };
      setKv('asset_slots', nextSlotsDup);
      assetSlots = nextSlotsDup;
      return sendJson(response, 200, {
        ok: true,
        deduplicated: true,
        assetId: dup.assetId,
        slot,
        url: dup.url,
        mime,
        imgMeta: metaMap[dup.assetId]?.imgMeta || imgMeta,
        slots: assetSlots,
      });
    }

    const assetId = 'asset_' + crypto.randomBytes(6).toString('hex');
    const storedName = `${assetId}${ext}`;
    const safeStored = safeResolveAssetPath(assetRoot, storedName);
    if (!safeStored.ok) return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
    const filePath = safeStored.path;
    const safeName = !name || name === '.' || name === '..' ? storedName : name;
    const url = '/assets/' + storedName;
    const nextSlots = {
      ...assetSlots,
      [slot]: { assetId, filename: safeName, mime, url }
    };
    const nextMeta = {
      ...metaMap,
      [assetId]: { sha256, contentKey, sizeBytes: bytes.length, imgMeta, url, filename: safeName },
    };

    writeFileSync(filePath, bytes, { flag: 'wx' });
    try {
      transaction(() => {
        insertAsset.run(assetId, slot, safeName, mime, storedName, Date.now());
        setKv('asset_slots', nextSlots);
        setKv('asset_meta_map', nextMeta);
      });
    } catch (error) {
      try {
        unlinkSync(filePath);
      } catch {
        // Preserve the original database error if cleanup fails.
      }
      throw error;
    }

    assetSlots = nextSlots;
    return sendJson(response, 200, {
      ok: true, deduplicated: false, assetId, slot, url, mime, imgMeta, sizeBytes: bytes.length, slots: assetSlots,
    });
  }

  const backupDir = dbPath === ':memory:' ? resolve(ROOT, 'data', 'backups') : join(dirname(resolve(dbPath)), 'backups');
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
    let walBytes = 0;
    try {
      if (dbPath !== ':memory:') walBytes = statSync(`${dbPath}-wal`).size;
    } catch {
      walBytes = 0;
    }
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
      db: { path: dbPath, integrity, walBytes, tables },
      llm: { configured: Boolean(key && base), baseUrlPresent: Boolean(base), model: process.env.P1_LLM_MODEL || '' },
      routes: { safeMode: process.env.P1_SAFE_MODE === '1' },
      backupsCount: listSqliteBackups(backupDir).length
    };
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

      if (method === 'GET' && assets.has(pathname)) {
        const [filename, mime] = assets.get(pathname);
        const filePath = resolve(STATIC, filename);
        const content = readFileSync(filePath);
        response.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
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

      if (method === 'POST' && pathname === '/api/assets/upload') {
        return uploadAsset(response, await readBody(request));
      }

      if (method === 'POST' && pathname === '/api/assets/clear') {
        const { slot } = await readBody(request);
        if (!allowedSlots.has(slot)) return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
        const nextSlots = { ...assetSlots };
        delete nextSlots[slot];
        setKv('asset_slots', nextSlots);
        assetSlots = nextSlots;
        return sendJson(response, 200, { ok: true, slot, cleared: true, slots: assetSlots });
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

      if (method === 'GET' && pathname === '/api/story-process/state') {
        const sp = getKv('story_process_state') || createStoryProcessState();
        const actorId = parsedUrl.searchParams.get('actorId') || 'jean';
        return sendJson(response, 200, {
          ok: true,
          storyProcess: sp,
          audit: auditStoryProcess(sp),
          steeringBlock: compileStorySteeringBlock(sp, { activeActorId: actorId }),
        });
      }

      if (method === 'POST' && pathname === '/api/story-process/update') {
        const body = await readBody(request);
        let sp = getKv('story_process_state') || createStoryProcessState();
        let out = { ok: true, state: sp };
        if (body?.op === 'syuzhet') out = setSyuzhetMode(sp, body.mode);
        else if (body?.op === 'foreshadow') out = upsertForeshadow(sp, body);
        else if (body?.op === 'bdi') out = updateCharacterBdi(sp, body);
        else if (body?.op === 'override') out = addAuthorOverride(sp, body.rule);
        else if (body?.op === 'reset') out = { ok: true, state: createStoryProcessState() };
        else return sendJson(response, 400, { ok: false, code: 'INVALID_STORY_OP' });
        if (!out.ok) return sendJson(response, 400, out);
        setKv('story_process_state', out.state);
        return sendJson(response, 200, {
          ok: true,
          storyProcess: out.state,
          audit: auditStoryProcess(out.state),
          steeringBlock: compileStorySteeringBlock(out.state, { activeActorId: body?.actorId || body?.id || 'jean' }),
        });
      }

      if (method === 'GET' && pathname === '/api/sim/state') {
        const sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const focusId = parsedUrl.searchParams.get('focusId') || sim.nodes[0]?.id;
        return sendJson(response, 200, { ok: true, sim, focusView: projectNodeFocus(sim, focusId) });
      }

      if (method === 'POST' && pathname === '/api/sim/inject') {
        const body = await readBody(request);
        const cur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const out = injectTextIntoSim(cur, String(body?.text || ''));
        if (!out.ok) return sendJson(response, 400, out);
        setKv('world_sim_plus_state', out.sim);
        return sendJson(response, 200, {
          ok: true, sim: out.sim, patch: out.patch, focusView: projectNodeFocus(out.sim, out.node.id),
        });
      }

      if (method === 'POST' && pathname === '/api/sim/step') {
        const body = await readBody(request, true);
        const cur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const out = stepWorldSim(cur, Number(body?.ticks || 1));
        setKv('world_sim_plus_state', out.sim);
        const focusId = body?.focusId || out.flashpoints[0]?.nodeId || out.sim.nodes[0]?.id;
        return sendJson(response, 200, {
          ok: true, sim: out.sim, flashpoints: out.flashpoints, focusView: projectNodeFocus(out.sim, focusId),
        });
      }

      if (method === 'POST' && pathname === '/api/sim/narrate') {
        const body = await readBody(request);
        const sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const view = projectNodeFocus(sim, body?.nodeId || sim.nodes[0]?.id);
        const llmBase = (process.env.P1_LLM_BASE_URL || '').replace(/\/+$/, '');
        const llmKey = process.env.P1_LLM_API_KEY || '';
        const llmModel = process.env.P1_LLM_MODEL || 'gemini-4-hydrogen';
        const authHdr = typeof request.headers.authorization === 'string' && request.headers.authorization.trim()
          ? request.headers.authorization.trim() : (llmKey ? `Bearer ${llmKey}` : '');
        const targetBase = typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
          ? body.llmBaseUrl.replace(/\/+$/, '') : llmBase;
        let narrative = '';
        let mode = 'offline_preview';
        let llmError = null;
        if (targetBase && authHdr) {
          const extraHeaders = { Authorization: authHdr };
          if (targetBase.includes(':18911')) extraHeaders['x-nt-project'] = String(body?.projectId || 'p1-sim');
          const up = await callStructuredLlm({
            baseUrl: targetBase, apiKey: authHdr, model: body?.model || llmModel,
            messages: [{ role: 'user', content: view.compactPrompt }],
            maxTokens: 400, temperature: 0.75, timeoutMs: 25000, extraHeaders,
          });
          if (up.ok) { narrative = up.content; mode = 'llm_live'; }
          else llmError = redactSecrets(up.errorCode || up.errorMessage);
        }
        if (!narrative) {
          narrative = `【第 ${view.tick} 拍 · ${view.focus.label}】当前处于「${view.stance}」（压力 ${view.focus.pressure}/100）。`
            + `上游来力 ${view.incoming.length} 条（威胁 ${view.threatScore}），下游波及 ${view.outgoing.length} 条。`
            + '（零算力摘要预览；如需小说级文笔，传入临时 Key 后仅耗费约 180 token 按需单点渲染）';
        }
        return sendJson(response, 200, {
          ok: true, mode, llmError, narrative, promptTokensEst: Math.ceil(view.compactPrompt.length / 2), focusView: view,
        });
      }

      if (method === 'POST' && pathname === '/api/sim/reset') {
        const fresh = createDefaultWorldSim();
        setKv('world_sim_plus_state', fresh);
        return sendJson(response, 200, { ok: true, sim: fresh, focusView: projectNodeFocus(fresh, fresh.nodes[0]?.id) });
      }

      if (method === 'GET' && pathname === '/api/database') {
        const saved = getKv('rp_mainline_state');
        const isDsmp = saved?.preset === 'dsmp_s2';
        const rpState = saved ? (isDsmp ? saved : createRpWorldState(saved)) : createRpWorldState();
        const customMeta = getKv('rm_database_meta') || {};
        const locations = Array.isArray(customMeta.locations) && customMeta.locations.length
          ? customMeta.locations : (isDsmp ? DSMP_LOCATIONS : DEFAULT_LOCATIONS);
        const npcs = customMeta.npcs && Object.keys(customMeta.npcs).length
          ? customMeta.npcs : (isDsmp ? DSMP_NPCS : DEFAULT_NPCS);
        const uiPrefs = getKv('rm_ui_prefs') || { skin: 'gilded' };
        return sendJson(response, 200, {
          ok: true,
          skins: WINDOW_SKINS,
          database: buildDatabaseFromRp({ rpState, locations, npcs, uiPrefs }),
        });
      }

      if (method === 'POST' && pathname === '/api/database/save') {
        const body = await readBody(request);
        const saved = getKv('rp_mainline_state');
        const isDsmp = saved?.preset === 'dsmp_s2';
        const rpState = saved ? (isDsmp ? saved : createRpWorldState(saved)) : createRpWorldState();
        const customMeta = getKv('rm_database_meta') || {};
        const res = applyDatabasePatch(rpState, body, customMeta);
        if (!res.ok) return sendJson(response, 400, res);
        const uiPrefs = getKv('rm_ui_prefs') || { skin: 'gilded' };
        if (res.skin) setKv('rm_ui_prefs', { ...uiPrefs, skin: res.skin });
        if (res.meta !== customMeta) setKv('rm_database_meta', res.meta);
        if (res.rpState !== rpState) setKv('rp_mainline_state', res.rpState);
        const nextRp = res.rpState;
        const nextMeta = res.meta || customMeta;
        const locs = Array.isArray(nextMeta.locations) && nextMeta.locations.length
          ? nextMeta.locations : (nextRp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS);
        const npcs = nextMeta.npcs && Object.keys(nextMeta.npcs).length
          ? nextMeta.npcs : (nextRp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spCur = getKv('story_process_state') || createStoryProcessState(nextRp.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
        const lastNarr = [...(nextRp.history || [])].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
        const liveUi = buildLiveStageUi({ rpState: nextRp, simState: simCur, storyProcess: spCur, turn: turnObj });
        const nextPrefs = res.skin ? { ...uiPrefs, skin: res.skin } : uiPrefs;
        return sendJson(response, 200, {
          ok: true,
          skins: WINDOW_SKINS,
          database: buildDatabaseFromRp({ rpState: nextRp, locations: locs, npcs, uiPrefs: nextPrefs }),
          state: nextRp, turn: turnObj, mode: lastNarr?.mode || null,
          locations: locs, npcs, liveUi,
          visuals: resolveStageVisuals(nextRp, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'GET' && pathname === '/api/projects') {
        const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
        const list = Array.isArray(idx.projects) ? idx.projects : [];
        return sendJson(response, 200, { ok: true, activeId: idx.activeId || 'default', projects: list });
      }

      if (method === 'POST' && pathname === '/api/projects/import') {
        const body = await readBody(request);
        const name = String(body?.name || body?.project?.name || '').trim().slice(0, 48);
        const idRaw = String(body?.id || body?.project?.id || name || `game_${Date.now()}`)
          .toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
        const id = idRaw || `game_${Date.now()}`;
        const baseRp = body?.project?.rpState || body?.rpState || (body?.preset === 'dsmp_s2' ? createDsmpRpState() : createRpWorldState({
          playerName: String(body?.playerName || '旅者').trim().slice(0, 24) || '旅者',
          companion: String(body?.companion || '温迪').trim().slice(0, 24) || '温迪',
          scene: String(body?.scene || 'windblume_plaza').trim().slice(0, 40) || 'windblume_plaza',
        }));
        let srcRp = { ...baseRp };
        const srcSim = body?.project?.simState || body?.simState || createDefaultWorldSim();
        const srcSp = body?.project?.storyProcess || body?.storyProcess || createStoryProcessState();
        if (srcRp?.preset !== 'dsmp_s2' && body?.openingText) {
          const opening = String(body.openingText).trim().slice(0, 800);
          srcRp = {
            ...srcRp,
            history: [{ role: 'narrator', speaker: srcRp.companion || '叙述者', mode: 'project_import',
              content: opening, choices: Array.isArray(body?.choices) ? body.choices.slice(0, 4) : [], turn: 1 }],
            turn: 1,
          };
        }
        setKv(`proj_${id}_rp`, srcRp);
        setKv(`proj_${id}_sim`, srcSim);
        setKv(`proj_${id}_sp`, srcSp);
        const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
        const entry = { id, name: name || srcRp.companion || id, preset: srcRp.preset || 'custom',
          companion: srcRp.companion || '温迪', scene: srcRp.scene || 'windblume_plaza' };
        const projects = [...(idx.projects || []).filter((p) => p.id !== id), entry].slice(-32);
        setKv('rp_projects_index', { activeId: id, projects });
        setKv('rp_mainline_state', srcRp);
        setKv('world_sim_plus_state', srcSim);
        setKv('story_process_state', srcSp);
        const lastNarr = [...(srcRp.history || [])].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
        const liveUi = buildLiveStageUi({ rpState: srcRp, simState: srcSim, storyProcess: srcSp, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, activeId: id, project: entry, projects, state: srcRp, turn: turnObj, mode: lastNarr?.mode || null,
          locations: srcRp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
          npcs: srcRp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
          liveUi,
          visuals: resolveStageVisuals(srcRp, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'POST' && pathname === '/api/projects/switch') {
        const body = await readBody(request);
        const id = String(body?.id || '').trim();
        const rp = getKv(`proj_${id}_rp`);
        if (!rp) return sendJson(response, 404, { ok: false, code: 'PROJECT_NOT_FOUND' });
        const sim = getKv(`proj_${id}_sim`) || createDefaultWorldSim();
        const sp = getKv(`proj_${id}_sp`) || createStoryProcessState();
        const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
        setKv('rp_projects_index', { ...idx, activeId: id });
        setKv('rp_mainline_state', rp);
        setKv('world_sim_plus_state', sim);
        setKv('story_process_state', sp);
        const lastNarr = [...(rp.history || [])].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
        const liveUi = buildLiveStageUi({ rpState: rp, simState: sim, storyProcess: sp, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, activeId: id, projects: idx.projects || [], state: rp, turn: turnObj, mode: lastNarr?.mode || null,
          locations: rp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
          npcs: rp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
          liveUi,
          visuals: resolveStageVisuals(rp, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'GET' && pathname === '/api/projects/export') {
        const rpState = getKv('rp_mainline_state') || createRpWorldState();
        const simState = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spPreset = rpState.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
        const storyProcess = getKv('story_process_state') || createStoryProcessState(spPreset);
        const idx = getKv('rp_projects_index') || { activeId: 'default' };
        return sendJson(response, 200, {
          ok: true, schema: 'p1.game_project.v1',
          project: { id: idx.activeId || 'default', name: rpState.preset === 'dsmp_s2' ? 'DSMP·第二季' : '风花之刻',
            rpState, simState, storyProcess },
        });
      }

      if (method === 'POST' && pathname === '/api/rp/save-slot') {
        const body = await readBody(request);
        const slot = Number(body?.slot);
        if (!Number.isInteger(slot) || slot < 1 || slot > 3) return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
        const rpState = getKv('rp_mainline_state') || createRpWorldState();
        const simState = getKv('world_sim_plus_state') || createDefaultWorldSim();
        setKv(`rp_quicksave_${slot}`, { slot, savedTurn: rpState.turn || 0, scene: rpState.scene,
          companion: rpState.companion, rpState, simState });
        return sendJson(response, 200, { ok: true, slot, savedTurn: rpState.turn || 0 });
      }

      if (method === 'POST' && pathname === '/api/rp/load-slot') {
        const body = await readBody(request);
        const slot = Number(body?.slot);
        const saved = getKv(`rp_quicksave_${slot}`);
        if (!saved?.rpState) return sendJson(response, 404, { ok: false, code: 'EMPTY_SAVE_SLOT' });
        setKv('rp_mainline_state', saved.rpState);
        if (saved.simState) setKv('world_sim_plus_state', saved.simState);
        const spCur = getKv('story_process_state') || createStoryProcessState(saved.rpState.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
        const rpState = saved.rpState;
        const simCur = saved.simState || createDefaultWorldSim();
        const lastNarr = [...(rpState.history || [])].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
        const liveUi = buildLiveStageUi({ rpState, simState: simCur, storyProcess: spCur, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, slot, state: rpState, turn: turnObj, mode: lastNarr?.mode || null,
          locations: rpState.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
          npcs: rpState.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
          liveUi,
          visuals: resolveStageVisuals(rpState, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'POST' && pathname === '/api/rp/undo') {
        const rpState = getKv('rp_mainline_state');
        if (!rpState || !Array.isArray(rpState.history) || rpState.history.length === 0) {
          return sendJson(response, 400, { ok: false, code: 'NOTHING_TO_UNDO' });
        }
        const hist = [...rpState.history];
        if (hist.at(-1)?.role === 'narrator') hist.pop();
        if (hist.at(-1)?.role === 'player') hist.pop();
        const nextRp = { ...rpState, history: hist, turn: Math.max(0, hist.filter((h) => h.role === 'narrator').length) };
        setKv('rp_mainline_state', nextRp);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spCur = getKv('story_process_state') || createStoryProcessState(nextRp.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
        const lastNarr = [...hist].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
        const liveUi = buildLiveStageUi({ rpState: nextRp, simState: simCur, storyProcess: spCur, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, state: nextRp, turn: turnObj, mode: lastNarr?.mode || null,
          locations: nextRp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
          npcs: nextRp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
          liveUi,
          visuals: resolveStageVisuals(nextRp, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'POST' && pathname === '/api/rp/preset') {
        const body = await readBody(request);
        const presetId = String(body?.preset || 'windblume');
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        let fresh;
        let nextSim = simCur;
        let locs = DEFAULT_LOCATIONS;
        let npcs = DEFAULT_NPCS;
        if (presetId === 'dsmp_s2') {
          fresh = createDsmpRpState();
          const ds = createDsmpSimNodes();
          nextSim = { tick: 0, title: ds.title, nodes: ds.nodes, edges: ds.edges,
            log: [{ tick: 0, kind: 'init', text: 'DSMP 第二季 · Technoblade 回归沙盘已加载。' }] };
          locs = DSMP_LOCATIONS;
          npcs = DSMP_NPCS;
        } else {
          fresh = createRpWorldState();
          nextSim = createDefaultWorldSim();
        }
        const nextSp = createStoryProcessState(presetId === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
        const nextOcGraph = createDefaultOcGraph(presetId === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
        setKv('rp_mainline_state', fresh);
        setKv('world_sim_plus_state', nextSim);
        setKv('story_process_state', nextSp);
        setKv('oc_mind_graph_state', nextOcGraph);
        const lastNarr = [...(fresh.history || [])].reverse().find((h) => h.role === 'narrator');
        const turnObj = lastNarr ? {
          speaker: lastNarr.speaker, narration: lastNarr.content,
          choices: lastNarr.choices || [], mode: lastNarr.mode,
        } : null;
        const liveUi = buildLiveStageUi({ rpState: fresh, simState: nextSim, storyProcess: nextSp, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, preset: presetId, mode: lastNarr?.mode || null, state: fresh,
          locations: locs, npcs, phases: presetId === 'dsmp_s2' ? DSMP_PHASES : [],
          sim: nextSim, focusView: projectNodeFocus(nextSim, nextSim.nodes[0]?.id),
          liveUi, turn: turnObj,
          visuals: resolveStageVisuals(fresh, liveUi, turnObj?.speaker || liveUi.companion),
        });
      }

      if (method === 'GET' && pathname === '/api/rp/state') {
        const saved = getKv('rp_mainline_state');
        const isDsmp = saved?.preset === 'dsmp_s2';
        const rpState = saved ? (isDsmp ? saved : createRpWorldState(saved)) : createRpWorldState();
        const locs = isDsmp ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
        const npcs = isDsmp ? DSMP_NPCS : DEFAULT_NPCS;
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
        const lastNarrator = [...(rpState.history || [])].reverse().find((h) => h.role === 'narrator');
        const mode = lastNarrator?.mode || null;
        const turnObj = lastNarrator ? {
          speaker: lastNarrator.speaker, narration: lastNarrator.content,
          choices: lastNarrator.choices || [], mode: lastNarrator.mode, loreIds: lastNarrator.loreIds || [],
          inventoryDelta: lastNarrator.inventoryDelta || [],
        } : null;
        const liveUi = buildLiveStageUi({ rpState, simState: simCur, storyProcess: spCur, turn: turnObj });
        return sendJson(response, 200, {
          ok: true, mode, preset: isDsmp ? 'dsmp_s2' : 'windblume',
          state: rpState, phases: isDsmp ? DSMP_PHASES : [],
          inventoryDelta: lastNarrator?.inventoryDelta || [],
          locations: locs, npcs,
          liveUi,
          visuals: resolveStageVisuals(rpState, liveUi, turnObj?.speaker || liveUi.companion),
          turn: turnObj,
        });
      }

      if (method === 'POST' && pathname === '/api/rp/lore') {
        const body = await readBody(request);
        const cur = createRpWorldState(getKv('rp_mainline_state') || {});
        const keys = Array.isArray(body?.keys)
          ? body.keys.map((k) => String(k || '').trim()).filter(Boolean)
          : String(body?.keys || '').split(/[,，\s]+/).map((k) => k.trim()).filter(Boolean);
        const content = String(body?.content || '').trim().slice(0, 400);
        if (!keys.length || !content) return sendJson(response, 400, { ok: false, code: 'INVALID_LORE_ENTRY' });
        const id = String(body?.id || `lore_${cur.lorebook.length + 1}`).trim().slice(0, 48);
        const nextLore = [...cur.lorebook.filter((l) => l.id !== id), { id, keys, content }].slice(-40);
        const nextState = createRpWorldState({ ...cur, lorebook: nextLore });
        setKv('rp_mainline_state', nextState);
        return sendJson(response, 200, { ok: true, entry: { id, keys, content }, state: nextState });
      }

      if (method === 'POST' && pathname === '/api/rp/reset') {
        const body = await readBody(request, true);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spCur = getKv('story_process_state') || createStoryProcessState('windblume');
        const fresh = createRpWorldState({
          playerName: typeof body?.playerName === 'string' && body.playerName.trim() ? body.playerName.trim() : '旅者',
          companion: typeof body?.companion === 'string' && body.companion.trim() ? body.companion.trim() : '温迪',
        });
        setKv('rp_mainline_state', fresh);
        const liveUi = buildLiveStageUi({ rpState: fresh, simState: simCur, storyProcess: spCur, turn: null });
        return sendJson(response, 200, {
          ok: true, mode: null, state: fresh, locations: DEFAULT_LOCATIONS, npcs: DEFAULT_NPCS,
          liveUi,
          visuals: resolveStageVisuals(fresh, liveUi, liveUi.companion),
        });
      }

      if (method === 'POST' && pathname === '/api/rp/turn') {
        const body = await readBody(request);
        const savedRp = getKv('rp_mainline_state');
        const isDsmp = savedRp?.preset === 'dsmp_s2';
        const cur = savedRp ? (isDsmp ? savedRp : createRpWorldState(savedRp)) : createRpWorldState();
        const locs = isDsmp ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
        const npcs = isDsmp ? DSMP_NPCS : DEFAULT_NPCS;
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
        const playerAction = typeof body?.action === 'string' ? body.action.trim() : '';
        const delta = body?.delta && typeof body.delta === 'object' ? body.delta : {};
        // Low-compute deterministic Gear Bus runs BEFORE the LLM so all existing engines co-drive the turn.
        const bus = runGearBusTurn({
          rpState: cur,
          simState: simCur,
          emergenceState,
          directorState,
          storyProcessState: spCur,
          festivalState,
          duelState,
          gearState,
          playerAction,
          actorId: body?.actorId || '',
        });
        const prompt = buildRpPrompt(cur, playerAction, bus.simState || simCur);
        if (isDsmp && prompt[0]?.role === 'system') {
          const ph = DSMP_PHASES[cur.phaseIndex ?? 0] || DSMP_PHASES[0];
          prompt[0] = {
            role: 'system',
            content: prompt[0].content.replace('《风花之刻》', '《DSMP 第二季 · Technoblade 回归》')
              + `\n【剧本核心原则】当前阶段=${ph.label}；目标=${ph.goal}；Technoblade 保持冷峻克制、黑色幽默、重契约护短、绝不无脑降智。`,
          };
        }
        // Apply unified gear steering block (Story Grid / BDI / switches / event page / Studio / External Ego).
        const rawStudio = getKv('unified_studio_state', null) || createEmptyStudioState();
        const studioCur = { ...rawStudio, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
        const studioSteer = compileStudioSteeringForRp(studioCur);
        const ocDigest = summarizeOcGraphForSteering(getOcGraph(), body?.actorId || cur.companion || '');
        if (prompt[0]?.role === 'system' && bus.compactSteeringBlock) {
          const extraParts = [bus.compactSteeringBlock, ocDigest, studioSteer].filter(Boolean);
          prompt[0] = { role: 'system', content: `${prompt[0].content}\n${extraParts.join('\n')}` };
        }
        const activeLore = retrieveActiveLore(cur.lorebook, [playerAction, ...cur.history.slice(-2).map((h) => h.content)]);
        const llmBase = (process.env.P1_LLM_BASE_URL || '').replace(/\/+$/, '');
        const llmKey = process.env.P1_LLM_API_KEY || '';
        const llmModel = process.env.P1_LLM_MODEL || 'gemini-4-hydrogen';
        let turnResult = null;
        let mode = 'offline_fallback';
        let llmError = null;
        const authHdr = typeof request.headers.authorization === 'string' && request.headers.authorization.trim()
          ? request.headers.authorization.trim()
          : (llmKey ? `Bearer ${llmKey}` : '');
        const targetBase = typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
          ? body.llmBaseUrl.replace(/\/+$/, '') : llmBase;
        if (targetBase && authHdr) {
          const extraHeaders = { Authorization: authHdr };
          if (targetBase.includes(':18911')) extraHeaders['x-nt-project'] = String(body?.projectId || 'p1-rp');
          const llmRes = await callStructuredLlm({
            baseUrl: targetBase,
            apiKey: authHdr,
            model: body?.model || llmModel,
            messages: prompt,
            maxTokens: 900,
            temperature: 0.8,
            timeoutMs: 25000,
            extraHeaders,
          });
          if (llmRes.ok || llmRes.errorCode === 'EMPTY_CONTENT') {
            const parsed = parseRpTurnOutput(llmRes.content);
            if (parsed.ok) { turnResult = parsed; mode = 'llm_live'; }
            else llmError = parsed.code;
          } else {
            llmError = redactSecrets(llmRes.errorCode === 'NETWORK_ERROR' ? llmRes.errorMessage : llmRes.errorCode);
          }
          diag.record({
            level: llmRes.ok ? 'info' : 'warn', scope: 'llm-gateway', traceId: `srv-${++traceCounter}`,
            code: llmRes.ok ? 'LLM_OK' : String(llmRes.errorCode || 'LLM_FAIL'), message: 'rp turn', latencyMs: llmRes.latencyMs,
          });
        }
        if (!turnResult) {
          turnResult = synthesizeLocalFallbackTurn(cur, playerAction);
          mode = 'offline_fallback';
        }
        const rawNext = applyRpTurn(cur, { playerAction, delta, turnResult, mode });
        // Guard against LLM returning a scene ID from the wrong preset (e.g. favonius_hq inside dsmp_s2).
        const validSceneIds = new Set(locs.map((l) => l.id));
        const fallbackScene = validSceneIds.has(cur.scene) ? cur.scene : (locs[0]?.id || rawNext.scene);
        const safeScene = validSceneIds.has(rawNext.scene) ? rawNext.scene : fallbackScene;
        const nextPhaseIdx = isDsmp ? Math.min(2, Math.floor((rawNext.turn || 0) / 4)) : 0;
        const nextState = isDsmp ? {
          ...rawNext,
          scene: safeScene,
          preset: 'dsmp_s2',
          phaseIndex: nextPhaseIdx,
          phaseLabel: DSMP_PHASES[nextPhaseIdx].label,
        } : { ...rawNext, scene: safeScene };
        setKv('rp_mainline_state', nextState);
        if (bus.simState) setKv('world_sim_plus_state', bus.simState);
        if (bus.emergenceState) saveEmergence(bus.emergenceState);
        if (bus.directorState) saveDirector(bus.directorState, trustBelief);
        saveGear(bus.gearState);
        const studioSync = syncRpTurnIntoStudio(studioCur, {
          playerAction,
          delta,
          note: playerAction || turnResult?.narration?.slice(0, 48) || '',
        });
        if (studioSync.ok && studioSync.state) setKv('unified_studio_state', studioSync.state);
        const lastHist = nextState.history[nextState.history.length - 1];
        const liveUi = buildLiveStageUi({
          rpState: nextState, simState: bus.simState || simCur, storyProcess: spCur, turn: turnResult,
        });
        return sendJson(response, 200, {
          ok: true, mode, preset: isDsmp ? 'dsmp_s2' : 'windblume',
          llmError, turn: turnResult, state: nextState, phases: isDsmp ? DSMP_PHASES : [],
          inventoryDelta: lastHist?.inventoryDelta || [],
          activeLore, locations: locs, npcs,
          liveUi,
          gearTrace: bus.gearTrace,
          studioSync: {
            interactionId: studioSync.interactionId,
            triggeredCount: studioSync.triggered?.length || 0,
            egoFired: studioSync.egoFired || 0,
            topAnchor: studioSync.state?.lastResult?.topAnchor || 'steady_state',
            tick: studioSync.state?.tick || 0,
          },
          gearSummary: {
            activePage: bus.activePage ? { id: bus.activePage.id, label: bus.activePage.label, trigger: bus.activePage.trigger } : null,
            switches: bus.gearState.switches,
            variables: bus.gearState.variables,
            selfSwitches: bus.gearState.selfSwitches,
          },
          visuals: resolveStageVisuals(nextState, liveUi, turnResult?.speaker || liveUi.companion),
          compiledPromptTurns: prompt.length,
        });
      }

      if (method === 'GET' && pathname === '/api/world-model/hierarchy') {
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        return sendJson(response, 200, { ok: true, hierarchy: encodeHierarchy(simCur, getOcGraph()) });
      }

      if (method === 'POST' && pathname === '/api/world-model/predict') {
        const body = await readBody(request, true);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const ocGraph = getOcGraph();
        const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
        const patch = rawText ? parseTextToCausalPatch(rawText, simCur) : null;
        if (patch && !patch.ok) return sendJson(response, 400, patch);
        const ticks = Number(body?.ticks) || 30;
        const residualThreshold = Number(body?.residualThreshold) || 14;
        const hier = encodeHierarchy(simCur, ocGraph);
        const baseline = predictHierarchy(hier, { ticks, action: null, residualThreshold });
        if (!baseline.ok) return sendJson(response, 400, baseline);
        const action = wmAction(patch, body);
        const candidate = predictHierarchy(hier, { ticks, action, residualThreshold });
        const horizon = wmHorizon(body?.ticks, 30, action, candidate);
        const r2 = (v) => Math.round(v * 100) / 100;
        const diff = {
          tension: r2(candidate.finalMacro.tension - baseline.finalMacro.tension),
          order: r2(candidate.finalMacro.order - baseline.finalMacro.order),
          stress: r2(candidate.finalMacro.stress - baseline.finalMacro.stress),
          flashpoints: candidate.flashpoints,
          baselineFlashpointCount: baseline.flashpoints.length,
          unfoldRequests: candidate.unfoldRequests,
          skippedColdRatio: candidate.skippedColdRatio,
          skippedColdRatioDelta: r2(candidate.skippedColdRatio - baseline.skippedColdRatio),
        };
        const mc = applyMacroConstraints(ocGraph, wmMacroState(candidate), { dryRun: true });
        const { graph: dryGraph, ...macroConstraintPreview } = mc;
        void dryGraph;
        return sendJson(response, 200, {
          ok: true, patch, baseline, candidate, diff, macroConstraintPreview,
          horizon, delayExceedsHorizon: horizon.delayExceedsHorizon,
        });
      }

      if (method === 'POST' && pathname === '/api/world-model/proxy') {
        const body = await readBody(request);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const proxy = projectFunctionalProxy(simCur, String(body?.nodeId || ''), wmPov(body));
        return sendJson(response, proxy.ok === false ? 404 : 200, { ok: proxy.ok !== false, proxy });
      }

      if (method === 'POST' && pathname === '/api/world-model/commit') {
        const body = await readBody(request);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        if (body?.expectedTick !== undefined && Number(body.expectedTick) !== simCur.tick) {
          return sendJson(response, 409, { ok: false, code: 'STALE_TICK', currentTick: simCur.tick });
        }
        const out = injectTextIntoSim(simCur, String(body?.text || ''));
        if (!out.ok) return sendJson(response, 400, { ok: false, code: out.code });
        const ocGraph = getOcGraph();
        const residualThreshold = Number(body?.residualThreshold) || 14;
        const hier = encodeHierarchy(out.sim, ocGraph);
        const commitAction = wmAction(out.patch, body);
        const pred = predictHierarchy(hier, {
          ticks: Number(body?.ticks) || 10, action: commitAction, residualThreshold,
        });
        if (!pred.ok) return sendJson(response, 400, pred);
        const fallbackNodeIds = Object.keys(emergenceState?.hotNodes || {}).slice(0, 3);
        const wake = emergenceState?.hotNodes
          ? routeResidualToWake(emergenceState, pred.residuals, { threshold: residualThreshold, fallbackNodeIds })
          : { ok: true, state: emergenceState, wokenNodeIds: [], coldSkipRate: pred.skippedColdRatio };
        const applyWake = body?.applyWake !== false && wake.state !== emergenceState;
        let nextOc = ocGraph;
        let thresholdFlips = [];
        if (body?.applyOc !== false) {
          const mc = applyMacroConstraints(ocGraph, wmMacroState(pred));
          if (mc.ok) { nextOc = mc.graph; thresholdFlips = mc.thresholdFlips; }
        }
        transaction(() => {
          setKv('world_sim_plus_state', out.sim);
          if (applyWake) setKv('emergence_state', wake.state);
          if (nextOc !== ocGraph) setKv('oc_mind_graph_state', nextOc);
        });
        if (applyWake) emergenceState = wake.state;
        diag.record({
          level: 'info', scope: 'world-model', traceId: `srv-${++traceCounter}`, code: 'COMMIT_OK',
          message: `commit tick=${out.sim?.tick} woken=${wake.wokenNodeIds?.length ?? 0}`,
        });
        const horizon = wmHorizon(body?.ticks, 10, commitAction, pred);
        const wakeMapping = wmWakeMapping(emergenceState, pred.residuals, wake, residualThreshold, fallbackNodeIds);
        return sendJson(response, 200, {
          ok: true, sim: out.sim, hierarchy: encodeHierarchy(out.sim, nextOc),
          wokenNodeIds: wake.wokenNodeIds, coldSkipRate: wake.coldSkipRate, thresholdFlips,
          horizon, delayExceedsHorizon: horizon.delayExceedsHorizon, wakeMapping,
        });
      }

      if (method === 'POST' && pathname === '/api/world-model/decode') {
        const body = await readBody(request);
        const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
        const before = JSON.stringify(simCur);
        const pov = wmPov(body);
        const proxy = projectFunctionalProxy(simCur, String(body?.nodeId || ''), pov);
        if (proxy.ok === false) return sendJson(response, 404, { ok: false, proxy });
        const prompt = wmDecodePrompt(simCur, proxy, pov);
        const llmBase = String(process.env.P1_LLM_BASE_URL || '').trim();
        const llmKey = String(process.env.P1_LLM_API_KEY || '').trim();
        const llmModel = String(process.env.P1_LLM_MODEL || '').trim();
        let narrative = '';
        let mode = 'offline_fallback';
        let llmError = null;
        if (llmBase && llmKey && llmModel) {
          const res = await callStructuredLlm({
            baseUrl: llmBase, apiKey: llmKey, model: llmModel,
            messages: [{ role: 'user', content: prompt }], maxTokens: 400, temperature: 0.7, timeoutMs: 25000,
          });
          if (res.ok) { narrative = res.content; mode = 'llm_live'; }
          else llmError = redactSecrets(res.errorCode || res.errorMessage);
          diag.record({
            level: res.ok ? 'info' : 'warn', scope: 'llm-gateway', traceId: `srv-${++traceCounter}`,
            code: res.ok ? 'LLM_OK' : String(res.errorCode || 'LLM_FAIL'), message: 'world-model decode', latencyMs: res.latencyMs,
          });
        }
        if (!narrative) narrative = `【offline_fallback · 未调用 LLM】${proxy.summary}`;
        if (JSON.stringify(getKv('world_sim_plus_state') || createDefaultWorldSim()) !== before) {
          return sendJson(response, 500, { ok: false, code: 'DECODE_MUTATED_SIM' });
        }
        return sendJson(response, 200, {
          ok: true, mode, llmError, narrative, proxy, promptTokensEst: Math.ceil(prompt.length / 2),
        });
      }

      if (method === 'GET' && pathname === '/api/gear/flow') {
        const savedRp = getKv('rp_mainline_state');
        const sceneId = String(savedRp?.scene || 'windblume_plaza');
        const activePage = findActiveEventPage(gearState.pages, gearState, { mapId: sceneId, eventId: 'scene_director' });
        return sendJson(response, 200, {
          ok: true,
          sceneId,
          activePage,
          switches: gearState.switches,
          variables: gearState.variables,
          selfSwitches: gearState.selfSwitches,
          pages: gearState.pages,
          lastTrace: gearState.lastTrace,
        });
      }

      if (method === 'POST' && pathname === '/api/gear/self-switch') {
        const body = await readBody(request);
        const key = makeSelfSwitchKey(body?.mapId || 'global', body?.eventId || 'scene_director', body?.letter || 'A');
        const nextSelf = { ...gearState.selfSwitches, [key]: Boolean(body?.value) };
        const nextGear = createGearState({ ...gearState, selfSwitches: nextSelf });
        saveGear(nextGear);
        return sendJson(response, 200, { ok: true, key, value: Boolean(body?.value), selfSwitches: nextGear.selfSwitches });
      }

      if (method === 'GET' && pathname === '/api/oc-sim/state') {
        const presetParam = String(parsedUrl.searchParams.get('preset') || '');
        const graph = getOcGraph(presetParam);
        const focusId = String(parsedUrl.searchParams.get('focusId') || graph.nodes[0]?.id || '');
        return sendJson(response, 200, {
          ok: true,
          graph,
          paramSchema: {
            nodeCategories: OC_PARAM_CATEGORIES,
            edgeFields: OC_EDGE_PARAM_SCHEMA,
            textCategories: OC_TEXT_CATEGORIES,
          },
          futures: previewThreeFutures(graph, focusId),
        });
      }

      if (method === 'POST' && pathname === '/api/oc-sim/reset') {
        const body = await readBody(request, true);
        const rpPreset = getKv('rp_mainline_state')?.preset === 'windblume' ? 'windblume' : 'dsmp_s2';
        const preset = body?.preset === 'windblume' ? 'windblume' : (body?.preset === 'dsmp_s2' ? 'dsmp_s2' : rpPreset);
        const fresh = createDefaultOcGraph(preset);
        setKv('oc_mind_graph_state', fresh);
        return sendJson(response, 200, {
          ok: true,
          graph: fresh,
          futures: previewThreeFutures(fresh, fresh.nodes[0]?.id || ''),
        });
      }

      if (method === 'POST' && pathname === '/api/oc-sim/edit') {
        const body = await readBody(request);
        const graph = getOcGraph();
        const res = applyOcGraphEdit(graph, body || {});
        if (!res.ok) return sendJson(response, 400, res);
        setKv('oc_mind_graph_state', res.graph);
        return sendJson(response, 200, res);
      }

      if (method === 'POST' && pathname === '/api/oc-sim/propagate') {
        const body = await readBody(request);
        const graph = getOcGraph();
        const srcId = String(body?.sourceId || graph.nodes[0]?.id || '');
        const impulse = Number.isFinite(Number(body?.impulse)) ? Number(body.impulse) : 22;
        const apply = body?.apply !== false;
        const res = propagatePulse(graph, {
          sourceId: srcId,
          impulse,
          maxHops: Number(body?.maxHops) || 3,
          reason: String(body?.reason || '手动脉冲推演'),
          apply,
        });
        if (!res.ok) return sendJson(response, 400, res);
        if (apply) setKv('oc_mind_graph_state', res.graph);
        return sendJson(response, 200, {
          ...res,
          futures: previewThreeFutures(res.graph, srcId),
        });
      }

      if (method === 'GET' && pathname === '/api/assets/audit') {
        const metaMap = getKv('asset_meta_map', {});
        const stored = listAssets().map((a) => ({
          ...a,
          sizeBytes: metaMap[a.assetId]?.sizeBytes ?? 0,
        }));
        const studioSt = getKv('unified_studio_state', null) || createEmptyStudioState();
        return sendJson(response, 200, {
          ...buildAssetAudit(stored, studioSt, assetSlots),
          index: buildAssetIndex(stored, metaMap, studioSt, assetSlots),
          gcPlan: planOrphanGc(stored, studioSt, assetSlots),
        });
      }

      if (method === 'POST' && pathname === '/api/assets/gc') {
        const body = await readBody(request, true);
        const dryRun = body?.dryRun !== false;
        const assetIds = Array.isArray(body?.assetIds) ? body.assetIds.map(String) : [];
        const metaMap = getKv('asset_meta_map', {});
        const stored = listAssets().map((a) => ({ ...a, sizeBytes: metaMap[a.assetId]?.sizeBytes ?? 0 }));
        const studioSt = getKv('unified_studio_state', null) || createEmptyStudioState();
        const plan = planOrphanGc(stored, studioSt, assetSlots);
        if (dryRun) return sendJson(response, 200, plan);
        const known = new Set(stored.map((a) => a.assetId));
        const deletable = new Set(plan.deletableIds);
        const referenced = assetIds.filter((id) => plan.referencedIds.includes(id));
        if (referenced.length) {
          return sendJson(response, 409, { ok: false, code: 'ASSET_REFERENCED', referencedIds: referenced });
        }
        const unknown = assetIds.filter((id) => !known.has(id) || !deletable.has(id));
        if (unknown.length) return sendJson(response, 404, { ok: false, code: 'ASSET_NOT_DELETABLE', assetIds: unknown });
        const targets = stored.filter((a) => assetIds.includes(a.assetId));
        const files = [];
        for (const a of targets) {
          const safe = safeResolveAssetPath(assetRoot, a.url.slice('/assets/'.length));
          if (!safe.ok) return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH', assetId: a.assetId });
          files.push(safe.path);
        }
        const nextMeta = { ...metaMap };
        transaction(() => {
          for (const a of targets) {
            deleteAssetRow.run(a.assetId);
            delete nextMeta[a.assetId];
          }
          setKv('asset_meta_map', nextMeta);
        });
        for (const p of files) {
          try { unlinkSync(p); } catch { /* file already gone; DB row is removed */ }
        }
        const reclaimBytes = targets.reduce((n, a) => n + (a.sizeBytes || 0), 0);
        return sendJson(response, 200, { ok: true, dryRun: false, deletedIds: targets.map((a) => a.assetId), reclaimBytes });
      }

      if (method === 'GET' && pathname === '/api/studio/state') {
        const saved = getKv('unified_studio_state', null) || createEmptyStudioState();
        const rpSaved = getKv('rp_mainline_state');
        const isDsmp = rpSaved?.preset === 'dsmp_s2';
        const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
        const withCtx = { ...saved, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
        const hist = normalizeHistory(getKv('unified_studio_history', createHistory()));
        return sendJson(response, 200, {
          ...buildStudioSnapshot(withCtx),
          canonical: buildCanonicalActorProjection({ ocGraph: getOcGraph(), studioActors: withCtx.actors, storyProcess: spCur }),
          undoCount: hist.undo.length,
          redoCount: hist.redo.length,
        });
      }

      if (method === 'POST' && pathname === '/api/studio/action') {
        const body = await readBody(request);
        const rawCur = getKv('unified_studio_state', null) || createEmptyStudioState();
        const rpSaved = getKv('rp_mainline_state');
        const isDsmp = rpSaved?.preset === 'dsmp_s2';
        const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
        const cur = { ...rawCur, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
        const opName = String(body?.op || '').trim();
        // Server-side sharded incremental Undo/Redo stack (stores only changed top-level slices).
        const HIST_SKIP = new Set([
          'select_focus', 'why', 'scrub', 'fork_compare', 'slot_refs',
          'cube_sample_tick', 'cube_resolve_cast', 'dispatch_preview', 'export_capsule',
          'export_project_bundle', 'studio_undo', 'studio_redo',
        ]);
        const hist = normalizeHistory(getKv('unified_studio_history', createHistory()));
        if (opName === 'studio_undo') {
          const u = stepUndo(hist, cur);
          if (u.ok) {
            setKv('unified_studio_state', u.state);
            setKv('unified_studio_history', u.history);
          }
          return sendJson(response, 200, {
            ...buildStudioSnapshot(u.state),
            canonical: buildCanonicalActorProjection({
              ocGraph: getOcGraph(), studioActors: u.state.actors, storyProcess: spCur,
            }),
            undoCount: u.history.undo.length,
            redoCount: u.history.redo.length,
            actionResult: { undone: u.ok, restoredSlices: u.restoredSlices, label: u.label || '' },
          });
        }
        if (opName === 'studio_redo') {
          const rd = stepRedo(hist, cur);
          if (rd.ok) {
            setKv('unified_studio_state', rd.state);
            setKv('unified_studio_history', rd.history);
          }
          return sendJson(response, 200, {
            ...buildStudioSnapshot(rd.state),
            canonical: buildCanonicalActorProjection({
              ocGraph: getOcGraph(), studioActors: rd.state.actors, storyProcess: spCur,
            }),
            undoCount: rd.history.undo.length,
            redoCount: rd.history.redo.length,
            actionResult: { redone: rd.ok, restoredSlices: rd.restoredSlices, label: rd.label || '' },
          });
        }
        const res = applyStudioAction(cur, body || {});
        if (!res.ok) return sendJson(response, 400, res);
        setKv('unified_studio_state', res.state);
        let nextHist = hist;
        let changedSlices = [];
        if (opName && !HIST_SKIP.has(opName)) {
          const rec = recordHistoryStep(hist, cur, res.state, { label: opName, maxSteps: 40 });
          nextHist = rec.history;
          changedSlices = rec.changedSlices;
          if (rec.recorded) setKv('unified_studio_history', nextHist);
        }
        return sendJson(response, 200, {
          ...buildStudioSnapshot(res.state),
          canonical: buildCanonicalActorProjection({ ocGraph: getOcGraph(), studioActors: res.state.actors, storyProcess: spCur }),
          undoCount: nextHist.undo.length,
          redoCount: nextHist.redo.length,
          actionResult: {
            changedSlices,
            patch: res.patch || null,
            step: res.step || null,
            vmTrace: res.vmTrace || null,
            compare: res.compare || null,
            why: res.why || null,
            scrub: res.scrub || null,
            capsule: res.capsule || null,
            refs: res.refs || null,
            dispatchDraft: res.dispatchDraft || null,
            cubeSample: res.cubeSample || null,
            cubeTransitions: res.cubeTransitions || null,
            passiveWarnings: res.passiveWarnings || null,
            emergedExecutions: res.emergedExecutions || null,
            castAssignments: res.castAssignments || null,
            addedCount: res.addedCount ?? null,
            diceResult: res.diceResult || null,
            projectBundle: res.projectBundle || null,
            icebergDiagnosis: res.icebergDiagnosis || null,
            icebergExplanation: res.icebergExplanation || null,
            icebergReplay: res.icebergReplay || null,
            nleOverlaps: res.nleOverlaps || null,
            shootingScript: res.shootingScript || null,
          },
        });
      }

      if (method === 'POST' && pathname === '/api/studio/dispatch-llm') {
        const body = await readBody(request);
        const text = String(body?.text || '').trim();
        const assets = body?.assets || '';
        const baseDraft = buildDispatchDraft({ text, assets });
        if (!baseDraft.ok) return sendJson(response, 400, baseDraft);
        const llmBase = String(process.env.P1_LLM_BASE_URL || '').trim();
        const llmKey = String(process.env.P1_LLM_API_KEY || '').trim();
        const llmModel = String(process.env.P1_LLM_MODEL || '').trim();
        if (!llmBase || !llmKey || !llmModel) {
          return sendJson(response, 200, { ...baseDraft, dispatchMode: 'offline_rule' });
        }
        try {
          const sys = '你是 OC 故事素材分拣助手。把输入的 TXT 与素材文件名拆成 JSON，只输出合法 JSON 对象。'
            + '格式：{"actors":[{"name":"","defense":""}],"scenes":[{"name":""}],'
            + '"icebergs":[{"label":"","domain":""}],"bundles":[{"label":"","form":"dialogue|cutscene|wits_duel|beat_tension"}]}';
          const resp = await callStructuredLlm({
            baseUrl: llmBase, apiKey: llmKey, model: llmModel,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: `TXT:\n${text}\n\n素材:\n${Array.isArray(assets) ? assets.join(', ') : assets}` },
            ],
            maxTokens: 900, temperature: 0.2, timeoutMs: 12000,
          });
          if (!resp.ok) throw new Error(`LLM_${resp.errorCode || 'FAILED'}`);
          const raw = String(resp.content || '');
          const match = raw.match(/\{[\s\S]*\}/);
          if (!match) throw new Error('LLM_NO_JSON');
          const parsed = JSON.parse(match[0]);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('LLM_BAD_OBJECT');
          }
          const warnings = [];
          const validForms = new Set([
            'dialogue', 'cutscene', 'explore', 'progress_clocks', 'wits_duel',
            'beat_tension', 'tactical_duel', 'montage', 'summary',
          ]);
          if (Array.isArray(parsed.actors)) {
            const cleanActors = parsed.actors.filter((a) => a && String(a.name || '').trim()).slice(0, 6);
            if (cleanActors.length > 0) {
              baseDraft.columns.actors = cleanActors.map((a, i) => ({
                id: `oc_l_${i + 1}`,
                name: String(a.name).trim().slice(0, 24),
                defense: String(a.defense || '先观察再回应').trim().slice(0, 80),
                selected: true,
              }));
            }
          }
          if (Array.isArray(parsed.scenes)) {
            const cleanScenes = parsed.scenes.filter((s) => s && String(s.name || '').trim()).slice(0, 4);
            if (cleanScenes.length > 0) {
              baseDraft.columns.scenes = cleanScenes.map((s, i) => ({
                id: `sc_l_${i + 1}`,
                name: String(s.name).trim().slice(0, 24),
                selected: true,
              }));
            }
          }
          if (Array.isArray(parsed.icebergs)) {
            const cleanIce = parsed.icebergs.filter((ic) => ic && String(ic.label || '').trim()).slice(0, 4);
            if (cleanIce.length > 0) {
              baseDraft.columns.icebergs = cleanIce.map((ic, i) => ({
                id: `ice_l_${i + 1}`,
                label: String(ic.label).trim().slice(0, 32),
                domain: String(ic.domain || '暗线').trim().slice(0, 20),
                emergence: 20, ratePerTick: 8, surfaceAt: 40, emergeAt: 75,
                passiveFactors: [{ target: 'scene.rumor', delta: 2 }],
                selected: true,
              }));
            }
          }
          if (Array.isArray(parsed.bundles)) {
            const cleanBnd = parsed.bundles.filter((b) => b && String(b.label || '').trim()).slice(0, 6);
            if (cleanBnd.length > 0) {
              const oldFrames = baseDraft.columns.bundles.flatMap((x) => x.artFacet?.frames || []);
              baseDraft.columns.bundles = cleanBnd.map((b, i) => {
                const rawForm = String(b.form || '').trim();
                const form = validForms.has(rawForm) ? rawForm : 'dialogue';
                if (rawForm && !validForms.has(rawForm)) warnings.push(`bundle[${i}].form invalid: ${rawForm}`);
                const iceRef = baseDraft.columns.icebergs[Math.min(i, baseDraft.columns.icebergs.length - 1)]?.id || null;
                const frames = form === 'cutscene' ? oldFrames : (oldFrames[i] ? [oldFrames[i]] : []);
                return {
                  id: `bnd_l_${i + 1}`,
                  label: String(b.label).trim().slice(0, 32),
                  category: form === 'cutscene' ? '过场' : (form === 'dialogue' ? '对话' : '冲突'),
                  triggerFacet: { mode: form === 'cutscene' ? 'touch' : 'action', summary: '由 LLM 分拣建议' },
                  artFacet: {
                    label: frames[0]?.label ? `${frames[0].label}序列` : '待补画面',
                    intro: '淡入', outro: '留痕定格', frames, maskFilter: '',
                  },
                  effectFacet: {
                    summary: '按多维向量记录变化',
                    commands: [{ op: 'add_trace', text: String(b.label).trim().slice(0, 14), kind: 'clue' }],
                  },
                  icebergRef: iceRef,
                  form,
                  selected: true,
                };
              });
              baseDraft.columns.timeline = baseDraft.columns.bundles.map((b, i) => ({
                id: `pl_l_${i + 1}`,
                refKind: 'bundle',
                refId: b.id,
                trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event',
                startTick: i * 2,
                duration: b.form === 'cutscene' ? 3 : 2,
                lane: 0,
                selected: true,
              }));
            }
          }
          // Keep icebergRef pointers coherent even if LLM replaced icebergs without replacing bundles.
          const iceIds = new Set(baseDraft.columns.icebergs.map((x) => x.id));
          baseDraft.columns.bundles = baseDraft.columns.bundles.map((b, i) => {
            if (b.icebergRef && !iceIds.has(b.icebergRef)) {
              const fallbackId = baseDraft.columns.icebergs[Math.min(i, baseDraft.columns.icebergs.length - 1)]?.id || null;
              return { ...b, icebergRef: fallbackId };
            }
            return b;
          });
          // Recompute summary accurately after LLM merge.
          baseDraft.summary = `识别 ${baseDraft.columns.actors.length} 个角色、`
            + `${baseDraft.columns.scenes.length} 个地方、`
            + `${baseDraft.columns.icebergs.length} 条冰山暗线、`
            + `${baseDraft.columns.bundles.length} 个多侧面结合体、`
            + `${baseDraft.assetCount} 张素材图`;
          return sendJson(response, 200, { ...baseDraft, dispatchMode: 'llm_enhanced', validationWarnings: warnings });
        } catch (err) {
          return sendJson(response, 200, {
            ...baseDraft,
            dispatchMode: 'offline_rule_fallback',
            fallbackReason: redactSecrets(String(err?.message || 'LLM_FAILED')).slice(0, 64),
          });
        }
      }

      if (method === 'POST' && pathname === '/api/rpgmaker/run') {
        const body = await readBody(request);
        const script = typeof body?.script === 'string' ? body.script : '';
        // Bind to persistent RPG Maker global switches/variables (no throwaway empty world!).
        const world = createRpgEventWorld({ switches: gearState.switches, variables: gearState.variables });
        const out = runSemanticScene(script, { world, autoBreathBeat: body?.autoBreathBeat !== false });
        if (out.ok && out.world) {
          saveGear(createGearState({
            ...gearState,
            switches: out.world.switches,
            variables: out.world.variables,
          }));
        }
        return sendJson(response, out.ok ? 200 : 400, {
          ...out,
          persisted: Boolean(out.ok),
        });
      }

      if (method === 'POST' && pathname === '/api/rpgmaker/compile') {
        const body = await readBody(request);
        const out = compileSemanticScript(typeof body?.script === 'string' ? body.script : '');
        return sendJson(response, out.ok ? 200 : 400, out);
      }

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

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(response, 200, healthReport());
      }

      if (method === 'POST' && pathname === '/api/ops/checkpoint') {
        const result = checkpointSqlite(db);
        return sendJson(response, result.ok ? 200 : 500, result);
      }

      if (method === 'POST' && pathname === '/api/ops/backup') {
        const result = backupSqlite(db, backupDir, { label: 'manual' });
        return sendJson(response, result.ok ? 200 : 500, result);
      }

      if (method === 'GET' && pathname === '/api/ops/diagnostics') {
        const limit = Number(parsedUrl.searchParams.get('limit')) || 50;
        const level = parsedUrl.searchParams.get('level') || undefined;
        return sendJson(response, 200, { ok: true, counts: diag.counts(), entries: diag.list({ limit, level }) });
      }

      if (method === 'GET' && pathname === '/api/ops/diagnostics/export') {
        const h = healthReport();
        const bundle = diag.exportBundle({
          meta: { version: h.version, nodeVersion: h.nodeVersion, dbIntegrity: h.db.integrity, safeMode: h.routes.safeMode,
            llmConfigured: h.llm.configured },
        });
        const body = JSON.stringify({ ok: true, version: h.version, uptimeSec: h.uptimeSec, ...bundle });
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="p1-diagnostics.json"',
        });
        return response.end(body);
      }

      if (method === 'GET' && pathname === '/api/ops/backups') {
        return sendJson(response, 200, { ok: true, backups: listSqliteBackups(backupDir) });
      }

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
          resolveStart({ port: server.address().port, host });
        });
      });
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = new Promise((resolveStop, reject) => {
        function finish(error) {
          try {
            db.close();
          } catch (closeError) {
            return reject(error ?? closeError);
          }
          if (error) return reject(error);
          resolveStop();
        }

        if (!server.listening) return finish();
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
