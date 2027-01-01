import { compileSemanticScript, runSemanticScene } from '../../core/rpgmaker_plus.mjs';
import { DEFAULT_LOCATIONS, DEFAULT_NPCS, createRpWorldState } from '../../core/rp_engine.mjs';
import { createDefaultWorldSim } from '../../core/world_sim_plus.mjs';
import { buildLiveStageUi } from '../../core/live_ui_schema.mjs';
import { DSMP_LOCATIONS, DSMP_NPCS, createDsmpRpState } from '../../core/presets.mjs';
import { WINDOW_SKINS, buildDatabaseFromRp, applyDatabasePatch } from '../../core/rm_database.mjs';
import { createGearState, findActiveEventPage, makeSelfSwitchKey } from '../../core/gear_bus.mjs';
import { createEventWorld as createRpgEventWorld } from '../../core/rpgmaker_events.mjs';
import { createStoryProcessState } from '../../core/story_process.mjs';
import {
  PROVIDER_KEYS,
  PROVIDER_DEFAULTS,
  LEGACY_DISABLED_KEYS,
  getBackboneModuleSpec,
  resolveModuleProviderState,
  evaluateModuleGate,
  buildNextProviderState,
  buildBackboneRuntimeStatus,
  hasAuthorAuthorization,
} from '../../core/module_runtime.mjs';

function buildTurnObject(rpState) {
  const lastNarr = [...(rpState.history || [])].reverse().find((h) => h.role === 'narrator');
  if (!lastNarr) return null;
  return {
    speaker: lastNarr.speaker,
    narration: lastNarr.content,
    choices: lastNarr.choices || [],
    mode: lastNarr.mode,
  };
}

function buildProjectStagePayload(rp, sim, sp, resolveStageVisuals) {
  const turnObj = buildTurnObject(rp);
  const liveUi = buildLiveStageUi({ rpState: rp, simState: sim, storyProcess: sp, turn: turnObj });
  return {
    state: rp,
    turn: turnObj,
    mode: turnObj?.mode || null,
    locations: rp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
    npcs: rp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
    liveUi,
    visuals: resolveStageVisuals(rp, liveUi, turnObj?.speaker || liveUi.companion),
  };
}

// System routes: /api/database*, /api/projects*, /api/gear/*, /api/rpgmaker/*, /api/backbone/*.
// Returns true when handled so the caller can stop routing; false otherwise.
export async function handleSystemRoute({ method, pathname, request, response, ctx }) {
  const { sendJson, readBody, getKv, setKv, resolveStageVisuals, getGearState, saveGear, activateProject } = ctx;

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
    sendJson(response, 200, {
      ok: true,
      skins: WINDOW_SKINS,
      database: buildDatabaseFromRp({ rpState, locations, npcs, uiPrefs }),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/database/save') {
    const body = await readBody(request);
    const saved = getKv('rp_mainline_state');
    const isDsmp = saved?.preset === 'dsmp_s2';
    const rpState = saved ? (isDsmp ? saved : createRpWorldState(saved)) : createRpWorldState();
    const customMeta = getKv('rm_database_meta') || {};
    const res = applyDatabasePatch(rpState, body, customMeta);
    if (!res.ok) {
      sendJson(response, 400, res);
      return true;
    }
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
    const spPreset = nextRp.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
    const spCur = getKv('story_process_state') || createStoryProcessState(spPreset);
    const turnObj = buildTurnObject(nextRp);
    const liveUi = buildLiveStageUi({ rpState: nextRp, simState: simCur, storyProcess: spCur, turn: turnObj });
    const nextPrefs = res.skin ? { ...uiPrefs, skin: res.skin } : uiPrefs;
    sendJson(response, 200, {
      ok: true,
      skins: WINDOW_SKINS,
      database: buildDatabaseFromRp({ rpState: nextRp, locations: locs, npcs, uiPrefs: nextPrefs }),
      state: nextRp,
      turn: turnObj,
      mode: turnObj?.mode || null,
      locations: locs,
      npcs,
      liveUi,
      visuals: resolveStageVisuals(nextRp, liveUi, turnObj?.speaker || liveUi.companion),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/projects') {
    const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
    const list = Array.isArray(idx.projects) ? idx.projects : [];
    sendJson(response, 200, { ok: true, activeId: idx.activeId || 'default', projects: list });
    return true;
  }

  if (method === 'POST' && pathname === '/api/projects/import') {
    const body = await readBody(request);
    const name = String(body?.name || body?.project?.name || '').trim().slice(0, 48);
    const idRaw = String(body?.id || body?.project?.id || name || `game_${Date.now()}`)
      .toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
    const id = idRaw || `game_${Date.now()}`;
    const baseRp = body?.project?.rpState || body?.rpState || (
      body?.preset === 'dsmp_s2' ? createDsmpRpState() : createRpWorldState({
        playerName: String(body?.playerName || '旅者').trim().slice(0, 24) || '旅者',
        companion: String(body?.companion || '温迪').trim().slice(0, 24) || '温迪',
        scene: String(body?.scene || 'windblume_plaza').trim().slice(0, 40) || 'windblume_plaza',
      })
    );
    let srcRp = { ...baseRp };
    const srcSim = body?.project?.simState || body?.simState || createDefaultWorldSim();
    const srcSp = body?.project?.storyProcess || body?.storyProcess || createStoryProcessState();
    if (srcRp?.preset !== 'dsmp_s2' && body?.openingText) {
      const opening = String(body.openingText).trim().slice(0, 800);
      srcRp = {
        ...srcRp,
        history: [{
          role: 'narrator',
          speaker: srcRp.companion || '叙述者',
          mode: 'project_import',
          content: opening,
          choices: Array.isArray(body?.choices) ? body.choices.slice(0, 4) : [],
          turn: 1,
        }],
        turn: 1,
      };
    }
    const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
    if (id === 'default' || getKv(`proj_${id}_rp`) || idx.activeId === id) {
      sendJson(response, 409, { ok: false, code: 'PROJECT_EXISTS', message: '工程编号已存在，请使用新编号。' });
      return true;
    }
    const entry = {
      id,
      name: name || srcRp.companion || id,
      preset: srcRp.preset || 'custom',
      companion: srcRp.companion || '温迪',
      scene: srcRp.scene || 'windblume_plaza',
    };
    const projects = [...(idx.projects || []), entry];
    if (!projects.some((p) => p.id === 'default')) projects.unshift({ id: 'default', name: '初始工程' });
    activateProject(idx, id, projects, { rp: srcRp, sim: srcSim, sp: srcSp });
    sendJson(response, 200, {
      ok: true,
      activeId: id,
      project: entry,
      projects,
      ...buildProjectStagePayload(srcRp, srcSim, srcSp, resolveStageVisuals),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/projects/switch') {
    const body = await readBody(request);
    const id = String(body?.id || '').trim();
    const idx = getKv('rp_projects_index') || { activeId: 'default', projects: [] };
    if (!getKv(`proj_${id}_rp`) && !(id === 'default' && idx.projects.some((p) => p.id === id))) {
      sendJson(response, 404, { ok: false, code: 'PROJECT_NOT_FOUND' });
      return true;
    }
    const { rp, sim, sp } = activateProject(idx, id, idx.projects);
    sendJson(response, 200, {
      ok: true,
      activeId: id,
      projects: idx.projects || [],
      ...buildProjectStagePayload(rp, sim, sp, resolveStageVisuals),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/projects/export') {
    const rpState = getKv('rp_mainline_state') || createRpWorldState();
    const simState = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spPreset = rpState.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
    const storyProcess = getKv('story_process_state') || createStoryProcessState(spPreset);
    const idx = getKv('rp_projects_index') || { activeId: 'default' };
    sendJson(response, 200, {
      ok: true,
      schema: 'p1.game_project.v1',
      project: {
        id: idx.activeId || 'default',
        name: rpState.preset === 'dsmp_s2' ? 'DSMP·第二季' : '风花之刻',
        rpState,
        simState,
        storyProcess,
      },
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/gear/flow') {
    const gearState = getGearState();
    const savedRp = getKv('rp_mainline_state');
    const sceneId = String(savedRp?.scene || 'windblume_plaza');
    const activePage = findActiveEventPage(gearState.pages, gearState, { mapId: sceneId, eventId: 'scene_director' });
    sendJson(response, 200, {
      ok: true,
      sceneId,
      activePage,
      switches: gearState.switches,
      variables: gearState.variables,
      selfSwitches: gearState.selfSwitches,
      pages: gearState.pages,
      lastTrace: gearState.lastTrace,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/gear/self-switch') {
    const gearState = getGearState();
    const body = await readBody(request);
    const key = makeSelfSwitchKey(body?.mapId || 'global', body?.eventId || 'scene_director', body?.letter || 'A');
    const nextSelf = { ...gearState.selfSwitches, [key]: Boolean(body?.value) };
    const nextGear = createGearState({ ...gearState, selfSwitches: nextSelf });
    saveGear(nextGear);
    sendJson(response, 200, { ok: true, key, value: Boolean(body?.value), selfSwitches: nextGear.selfSwitches });
    return true;
  }

  if (method === 'POST' && pathname === '/api/rpgmaker/run') {
    const gearState = getGearState();
    const body = await readBody(request);
    const script = typeof body?.script === 'string' ? body.script : '';
    const world = createRpgEventWorld({ switches: gearState.switches, variables: gearState.variables });
    const out = runSemanticScene(script, { world, autoBreathBeat: body?.autoBreathBeat !== false });
    if (out.ok && out.world) {
      saveGear(createGearState({
        ...gearState,
        switches: out.world.switches,
        variables: out.world.variables,
      }));
    }
    sendJson(response, out.ok ? 200 : 400, {
      ...out,
      persisted: Boolean(out.ok),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/rpgmaker/compile') {
    const body = await readBody(request);
    const out = compileSemanticScript(typeof body?.script === 'string' ? body.script : '');
    sendJson(response, out.ok ? 200 : 400, out);
    return true;
  }

  if (method === 'GET' && pathname === '/api/backbone/status') {
    sendJson(response, 200, buildBackboneRuntimeStatus(getKv));
    return true;
  }

  if (method === 'POST' && pathname === '/api/backbone/provider') {
    const body = await readBody(request);
    if (!hasAuthorAuthorization(body)) {
      sendJson(response, 403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
        reason: '需要作者授权（authorization.observer="author"）才能变更公共主干提供者状态。',
      });
      return true;
    }
    const moduleId = String(body?.moduleId || body?.id || '').trim();
    const spec = getBackboneModuleSpec(moduleId);
    if (!spec) {
      sendJson(response, 404, {
        ok: false,
        code: 'UNKNOWN_MODULE',
        reason: `未找到公共主干模块「${moduleId}」。`,
      });
      return true;
    }
    const cur = resolveModuleProviderState(getKv, spec.id);
    const next = buildNextProviderState(cur, body, PROVIDER_DEFAULTS[spec.id], `alt.${spec.id}`);
    setKv(PROVIDER_KEYS[spec.id], next);
    const legacyKey = LEGACY_DISABLED_KEYS[spec.id];
    if (legacyKey && (body?.op === 'disable' || body?.op === 'enable' || body?.op === 'recover' || body?.op === 'reset')) {
      setKv(legacyKey, !next.enabled);
    }
    const gate = evaluateModuleGate(getKv, spec.id, spec.affectedOps);
    sendJson(response, 200, {
      ok: true,
      moduleId: spec.id,
      provider: next,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      gate,
      runtime: buildBackboneRuntimeStatus(getKv),
    });
    return true;
  }

  return false;
}
