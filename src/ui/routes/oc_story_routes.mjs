import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildStoryGrammarRules,
  compileStoryFactors,
  generateStoryBeats,
} from '../../core/story_grammar.mjs';
import { createDefaultWorldSim, injectTextIntoSim, stepWorldSim, projectNodeFocus } from '../../core/world_sim_plus.mjs';
import { ocRevision } from './oc_revision.mjs';
import { matchIdentity } from '../../core/actor_identity.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { syncOcGraphMemories } from '../../infrastructure/memory_store_sqlite.mjs';
import {
  createStoryProcessState,
  setSyuzhetMode,
  upsertForeshadow,
  updateCharacterBdi,
  addAuthorOverride,
  auditStoryProcess,
  compileStorySteeringBlock,
  STORY_PROCESS_MODULE_VERSION,
  STORY_PROVIDER_ID,
  ensureStoryWorkbenchState,
  storyProcessRevision,
  resolveStoryWorkbench,
  planStoryEdit,
  applyStoryPlan,
  compileDirectorDraftFromStory,
  projectActivityEventCandidates,
  buildAdoptActivityEventPatch,
  projectLifeEventCandidates,
  buildAdoptLifeEventPatch,
  verifyLifeEventSourceCurrent,
} from '../../core/story_process.mjs';
import { runEpoch, checkTurn, persistReceipt } from './turn_receipts.mjs';
import { ensurePluginRegistry, togglePluginEnabled, setPluginParam } from '../../core/plugin_host.mjs';
import {
  createDefaultOcGraph,
  propagatePulse,
  previewThreeFutures,
  applyOcGraphEdit,
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
  OC_TEXT_CATEGORIES,
  OC_MIND_MODULE_VERSION,
  ocGraphRevision,
  resolveOcSubject,
  planOcEdit,
  applyOcPlan,
} from '../../core/oc_mind_engine.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';
import { resolveModelProviders } from '../../core/model_providers.mjs';
import {
  PROVIDER_KEYS,
  LEGACY_DISABLED_KEYS,
  resolveCanonicalProviderState,
  evaluateProviderGate,
  buildNextProviderState,
  hasAuthorAuthorization,
} from '../../core/module_runtime.mjs';
import {
  createBackboneRegistry,
  resolveBackbone,
  planBackbone,
  applyBackbone,
} from '../../core/backbone_contract.mjs';

// Story-process, world-sim and OC-sim routes (/api/story-process/*, /api/sim/*, /api/oc-sim/*).
// ctx: { sendJson, readBody, getKv, setKv, getOcGraph, transaction }.
// Returns true when the request was handled, false so the caller can continue routing.
const OC_PROVIDER_KEY = PROVIDER_KEYS.oc;
const OC_RECEIPTS_KEY = 'oc_module_receipts';
const OC_DEFAULT_PROVIDER = { enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality', label: '内置人格传播引擎' };
const ocProviderState = (getKv) => resolveCanonicalProviderState({
  canonical: getKv(OC_PROVIDER_KEY),
  defaults: OC_DEFAULT_PROVIDER,
});
const ocReceipts = (getKv) => ({ ...(getKv(OC_RECEIPTS_KEY) || {}) });
const STORY_PROVIDER_KEY = PROVIDER_KEYS.story;
const STORY_PLUGIN_ID = 'core_story_workbench';
const STORY_DEFAULT_PROVIDER = {
  enabled: true, version: STORY_PROCESS_MODULE_VERSION, providerId: STORY_PROVIDER_ID, label: '内置故事图谱与编排引擎',
};
const storyProviderState = (getKv) => {
  const canonical = getKv(STORY_PROVIDER_KEY);
  const studio = getKv('unified_studio_state');
  const reg = ensurePluginRegistry(studio);
  const plugin = reg.plugins?.[STORY_PLUGIN_ID];
  return resolveCanonicalProviderState({
    canonical,
    pluginEnabled: plugin ? plugin.enabled !== false : undefined,
    legacyDisabled: getKv(LEGACY_DISABLED_KEYS.story),
    defaults: STORY_DEFAULT_PROVIDER,
  });
};
const WORLD_PROVIDER_KEY = PROVIDER_KEYS.world;
const WORLD_EXPECTED_VERSION = '1.0.0';
const WORLD_DEFAULT_PROVIDER = { enabled: true, version: WORLD_EXPECTED_VERSION, providerId: 'studio.world', label: '内置世界沙盘引擎' };
const worldProviderStateForSim = (getKv) => resolveCanonicalProviderState({
  canonical: getKv(WORLD_PROVIDER_KEY),
  legacyDisabled: getKv(LEGACY_DISABLED_KEYS.world),
  defaults: WORLD_DEFAULT_PROVIDER,
});
const activeProjectId = (getKv) => {
  const id = getKv('rp_projects_index')?.activeId;
  return typeof id === 'string' && id ? id : 'default';
};
const OC_BACKBONE_SCOPE = 'oc_mind_graph';
const ocStableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const ocBackboneRegistry = (providerState = {}) => {
  const ver = typeof providerState.version === 'string' && /^\d+\.\d+\.\d+$/.test(providerState.version)
    ? providerState.version
    : OC_MIND_MODULE_VERSION;
  return createBackboneRegistry([{
    id: providerState.providerId || OC_DEFAULT_PROVIDER.providerId,
    version: ver,
    enabled: providerState.enabled !== false,
    readOnly: false,
    observers: ['author', 'player', 'public', 'ally', 'rival'],
    reads: ['oc.nodes', 'oc.edges', 'oc.beliefs', 'oc.values'],
    writes: ['oc.nodes', 'oc.edges', 'oc.beliefs', 'oc.values', 'oc.tick'],
    operations: ['move_node', 'update_node', 'upsert_edge', 'delete_edge'],
  }]);
};
const resolveOcBackboneEnvelope = (graph, provider, { observer = 'author', nodeId = '', purpose = 'inspect' } = {}) => {
  const safeObs = ['author', 'player', 'public', 'ally', 'rival'].includes(observer) ? observer : 'player';
  const ref = { id: nodeId || graph?.preset || 'dsmp_s2', kind: nodeId ? 'oc_node' : 'oc_graph' };
  return resolveBackbone(ocBackboneRegistry(provider), {
    providerId: provider.providerId || OC_DEFAULT_PROVIDER.providerId,
    observer: safeObs,
    scope: OC_BACKBONE_SCOPE,
    ref,
    purpose,
  });
};
const buildOcBackbonePlan = (graph, provider, patch, { currentRev, observer = 'author', seed = 'oc-plan-v1' } = {}) => {
  const resolved = resolveOcBackboneEnvelope(graph, provider, { observer, purpose: 'plan' });
  if (!resolved.ok) return resolved;
  return planBackbone(resolved, { patch, currentRev }, {
    ruleVersion: OC_MIND_MODULE_VERSION,
    at: Number(graph?.tick) || 0,
    seed: String(seed || 'oc-plan-v1'),
  });
};
const verifyOcBackbonePlan = (graph, provider, plan, { expectedOcRev = null, currentRev }) => {
  const provId = provider.providerId || OC_DEFAULT_PROVIDER.providerId;
  const provVer = provider.version || OC_MIND_MODULE_VERSION;
  const curTick = Number(graph?.tick) || 0;
  if (plan?.schema !== 'p1.backbone_plan.v1' || typeof plan?.planId !== 'string' || !plan.planId.trim()) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_envelope' };
  }
  if (plan.providerId !== provId) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'provider_mismatch' };
  }
  if (plan.providerVersion !== provVer || plan.ruleVersion !== OC_MIND_MODULE_VERSION) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'version_mismatch' };
  }
  if (plan.scope !== OC_BACKBONE_SCOPE) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'scope_mismatch' };
  }
  if (plan.at !== curTick) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'base_rev_mismatch' };
  }
  if (typeof plan.seed !== 'string') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'seed_invalid' };
  }
  const patch = plan?.input?.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_patch' };
  }
  const expected = expectedOcRev || plan?.input?.currentRev;
  if (expected && expected !== currentRev) {
    return { ok: false, code: 'STALE_OC_GRAPH', currentRev, expectedOcRev: expected };
  }
  const domainPlan = planOcEdit(graph, patch, {
    expectedOcRev: expected || null,
    observer: 'author',
    providerState: provider,
    seed: plan.seed,
  });
  if (!domainPlan.ok) return domainPlan;
  const canonical = buildOcBackbonePlan(graph, provider, patch, {
    currentRev,
    observer: 'author',
    seed: plan.seed,
  });
  if (!canonical.ok) return canonical;
  if (canonical.planId !== plan.planId || ocStableJson(canonical.plan) !== ocStableJson(plan)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'canonical_plan_mismatch' };
  }
  return { ok: true, canonical, domainPlan, patch: canonical.plan.input.patch };
};
const storyPreset = (getKv) => getKv('rp_mainline_state')?.preset || 'windblume';
const storyReceiptKey = (projectId, commandId) => JSON.stringify(['story-process-receipt-v1', projectId, commandId]);

const STORY_GRAMMAR_BUNDLE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'static',
  'vendor',
  'story-grammar',
  'story-grammar.bundle.js',
);
let cachedStoryGrammar = null;
const loadStoryGrammarModule = () => {
  if (cachedStoryGrammar) return cachedStoryGrammar;
  try {
    const src = readFileSync(STORY_GRAMMAR_BUNDLE, 'utf8');
    const sandbox = {};
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: 'vendor/story-grammar/story-grammar.bundle.js' });
    cachedStoryGrammar = sandbox.StoryGrammar || null;
    return cachedStoryGrammar;
  } catch {
    return null;
  }
};

export async function handleOcStoryRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/story-process/') && !pathname.startsWith('/api/sim/')
    && !pathname.startsWith('/api/oc-sim/') && pathname !== '/api/story/grammar-preview') return false;
  const { readBody, getKv, setKv, getOcGraph, transaction } = ctx;
  const parsedUrl = new URL(request.url, 'http://127.0.0.1');
  // Handlers below reply via 'return sendJson(...)'; make that signal handled.
  const sendJson = (res, status, payload) => {
    ctx.sendJson(res, status, payload?.graph ? { ...payload, ocRev: ocRevision(payload.graph) } : payload);
    return true;
  };
  const stale = body => body?.expectedOcRev !== undefined && body.expectedOcRev !== ocRevision(getOcGraph());
  const conflict = () => sendJson(response, 409, { ok: false, code: 'STALE_OC_GRAPH' });

  if (method === 'GET' && pathname === '/api/oc-sim/provider') {
    const graph = getOcGraph();
    const provider = ocProviderState(getKv);
    const gate = evaluateProviderGate(provider, OC_MIND_MODULE_VERSION, ['resolve', 'plan', 'apply', 'edit', 'propagate', 'reset']);
    const receipts = ocReceipts(getKv);
    return sendJson(response, 200, {
      ok: true,
      provider,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: OC_MIND_MODULE_VERSION,
      ocGraphRev: ocGraphRevision(graph),
      ocRev: ocRevision(graph),
      tick: Number(graph?.tick) || 0,
      receiptCount: Object.keys(receipts).length,
      recentReceipts: Object.values(receipts).slice(-5).reverse(),
    });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/provider') {
    const body = await readBody(request);
    const cur = ocProviderState(getKv);
    const next = buildNextProviderState(cur, body, OC_DEFAULT_PROVIDER, 'studio.personality.alt');
    setKv(OC_PROVIDER_KEY, next);
    const gate = evaluateProviderGate(next, OC_MIND_MODULE_VERSION, ['resolve', 'plan', 'apply', 'edit', 'propagate', 'reset']);
    return sendJson(response, 200, {
      ok: true,
      provider: next,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: OC_MIND_MODULE_VERSION,
    });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/resolve') {
    const body = await readBody(request);
    const graph = getOcGraph();
    const provider = ocProviderState(getKv);
    const observer = String(body?.observer || 'author');
    const nodeId = String(body?.nodeId || '');
    const purpose = String(body?.purpose || 'inspect');
    const res = resolveOcSubject(graph, {
      nodeId,
      observer,
      purpose,
      providerState: provider,
    });
    const backbone = res.ok
      ? resolveOcBackboneEnvelope(graph, provider, { observer, nodeId: res.ref?.id || nodeId, purpose })
      : undefined;
    const status = res.ok ? 200
      : (res.code === 'UNKNOWN_NODE' ? 404
        : (res.code === 'PROVIDER_DISABLED' ? 503
          : (res.code === 'PROVIDER_VERSION_MISMATCH' ? 409 : 400)));
    return sendJson(response, status, {
      ...res,
      ...(backbone?.ok ? { backbone } : {}),
      ocGraphRev: res.ocRev,
      ocRev: ocRevision(graph),
    });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/plan') {
    const body = await readBody(request);
    const graph = getOcGraph();
    const provider = ocProviderState(getKv);
    const observer = String(body?.observer || 'author');
    const patch = body?.patch || {};
    if (body?.linkedActorId !== undefined) {
      const studio = getKv('unified_studio_state');
      const cards = Object.values(studio?.actors || {});
      const actor = cards.find((a) => a.id === body.linkedActorId);
      const link = matchIdentity(actor, cards, graph.nodes.filter((n) => n.kind === 'oc'), { requireId: true });
      const targetNodeId = patch.op === 'upsert_edge' ? patch.from : patch.nodeId;
      if (!link || link.id !== targetNodeId || body.expectedRev !== (studio?.studioRev || 0)) {
        return sendJson(response, 409, { ok: false, code: 'STALE_OC_BINDING', ocGraphRev: ocGraphRevision(graph) });
      }
    }
    const seed = String(body?.seed || 'oc-plan-v1');
    const res = planOcEdit(graph, patch, {
      expectedOcRev: body?.expectedOcGraphRev || null,
      observer,
      providerState: provider,
      seed,
    });
    const bbPlan = res.ok
      ? buildOcBackbonePlan(graph, provider, patch, { currentRev: res.currentRev, observer, seed })
      : null;
    if (res.ok && !bbPlan?.ok) {
      return sendJson(response, 400, { ...bbPlan, ocRev: ocRevision(graph) });
    }
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (res.code === 'STALE_OC_GRAPH' || res.code === 'PROVIDER_VERSION_MISMATCH' ? 409
          : (res.code === 'FORBIDDEN_OBSERVER' ? 403 : 400)));
    return sendJson(response, status, res.ok ? {
      ...res,
      planId: bbPlan.planId,
      plan: bbPlan.plan,
      backbonePlan: bbPlan.plan,
      domainPlan: res.plan,
      domainPlanId: res.planId,
      ocRev: ocRevision(graph),
    } : { ...res, ocRev: ocRevision(graph) });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/apply') {
    const body = await readBody(request);
    const graph = getOcGraph();
    const provider = ocProviderState(getKv);
    const receipts = ocReceipts(getKv);
    // Fail closed: require explicit author authorization consistently with /api/story-process/apply.
    if (!hasAuthorAuthorization(body)) {
      return sendJson(response, 403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
        ocGraphRev: ocGraphRevision(graph),
      });
    }
    const incomingPlan = body?.plan || null;
    const isBackbonePlan = incomingPlan?.schema === 'p1.backbone_plan.v1';
    const commandId = String(body?.commandId || '').trim();
    const priorReceipt = commandId && Object.hasOwn(receipts, commandId) ? receipts[commandId] : null;
    const patchForBinding = (isBackbonePlan ? incomingPlan?.input?.patch : incomingPlan?.patch) || {};
    if (body?.linkedActorId !== undefined) {
      const studio = getKv('unified_studio_state');
      const cards = Object.values(studio?.actors || {});
      const actor = cards.find((a) => a.id === body.linkedActorId);
      const link = matchIdentity(actor, cards, graph.nodes.filter((n) => n.kind === 'oc'), { requireId: true });
      const targetNodeId = patchForBinding.op === 'upsert_edge' ? patchForBinding.from : patchForBinding.nodeId;
      if (!link || link.id !== targetNodeId || body.expectedRev !== (studio?.studioRev || 0)) {
        return sendJson(response, 409, { ok: false, code: 'STALE_OC_BINDING', ocGraphRev: ocGraphRevision(graph) });
      }
    }
    const currentRev = ocGraphRevision(graph);
    const expectedOcRev = body?.expectedOcGraphRev || null;
    let res;
    if (isBackbonePlan) {
      const gate = evaluateProviderGate(provider, OC_MIND_MODULE_VERSION, ['apply']);
      if (!gate.ok) {
        return sendJson(response, gate.status, {
          ok: false,
          code: gate.code,
          reason: gate.reason,
          providerId: provider.providerId,
          version: provider.version,
          ocGraphRev: currentRev,
        });
      }
      const backboneRes = applyBackbone({
        plan: incomingPlan,
        commandId,
        targetVersion: expectedOcRev || incomingPlan?.input?.currentRev || currentRev,
        authorization: body.authorization,
        priorReceipt,
      });
      if (!backboneRes.ok) {
        const st = backboneRes.code === 'COMMAND_CONFLICT' ? 409
          : (backboneRes.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400);
        return sendJson(response, st, { ...backboneRes, ocGraphRev: currentRev });
      }
      if (backboneRes.replayed) {
        return sendJson(response, 200, {
          ok: true,
          replayed: true,
          receipt: backboneRes.receipt,
          ocGraphRev: currentRev,
          ocRev: ocRevision(graph),
        });
      }
      const verified = verifyOcBackbonePlan(graph, provider, incomingPlan, {
        expectedOcRev,
        currentRev,
      });
      if (!verified.ok) {
        const st = verified.code === 'PROVIDER_DISABLED' ? 503
          : (['STALE_OC_GRAPH', 'PLAN_TAMPERED', 'PROVIDER_VERSION_MISMATCH'].includes(verified.code) ? 409 : 400);
        return sendJson(response, st, { ...verified, ocGraphRev: currentRev });
      }
      res = applyOcPlan(graph, {
        plan: verified.domainPlan.plan,
        commandId,
        expectedOcRev,
        authorization: body.authorization,
        receipts: {},
        providerState: provider,
      });
      if (res.ok && !res.replayed) {
        const receipt = Object.freeze({
          ...res.receipt,
          schema: 'p1.backbone_receipt.v1',
          planId: verified.canonical.planId,
          domainPlanId: verified.domainPlan.planId,
          targetVersion: expectedOcRev || incomingPlan?.input?.currentRev || currentRev,
        });
        res = { ...res, receipt, receipts: { ...receipts, [commandId]: receipt } };
      }
    } else {
      res = applyOcPlan(graph, {
        plan: incomingPlan,
        commandId,
        expectedOcRev,
        authorization: body.authorization,
        receipts,
        providerState: provider,
      });
    }
    if (res.ok && !res.replayed) {
      const persist = () => {
        if (ctx.db && typeof ctx.withMemorySyncSuppressed === 'function') {
          ctx.withMemorySyncSuppressed(() => setKv('oc_mind_graph_state', res.graph));
        } else {
          setKv('oc_mind_graph_state', res.graph);
        }
        setKv(OC_RECEIPTS_KEY, res.receipts);
        if (ctx.db) syncOcGraphMemories(ctx.db, res.graph, { wrapTx: false });
      };
      if (typeof transaction === 'function') transaction(persist);
      else persist();
    }
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (['STALE_OC_GRAPH', 'COMMAND_CONFLICT', 'PROVIDER_VERSION_MISMATCH', 'PLAN_TAMPERED'].includes(res.code) ? 409
          : (res.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400)));
    const reason = !res.ok && (res.code === 'PROVIDER_DISABLED' || res.code === 'PROVIDER_VERSION_MISMATCH')
      ? evaluateProviderGate(provider, OC_MIND_MODULE_VERSION, ['apply']).reason
      : res.reason;
    return sendJson(response, status, {
      ...res,
      ...(reason ? { reason } : {}),
      ocGraphRev: ocGraphRevision(res.graph || graph),
      receipts: undefined,
    });
  }

  if (method === 'GET' && pathname === '/api/story-process/provider') {
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const provider = storyProviderState(getKv);
    const gate = evaluateProviderGate(provider, STORY_PROCESS_MODULE_VERSION, ['resolve', 'plan', 'apply', 'update']);
    return sendJson(response, 200, {
      ok: true,
      provider,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: STORY_PROCESS_MODULE_VERSION,
      storyRev: storyProcessRevision(sp),
      rev: sp.rev,
      epoch: runEpoch(ctx),
      projectId: activeProjectId(getKv),
      standaloneMode: sp.standaloneMode,
      historyCount: sp.history.length,
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/provider') {
    const body = await readBody(request);
    const cur = storyProviderState(getKv);
    const next = buildNextProviderState(cur, body, STORY_DEFAULT_PROVIDER, 'studio.story.alt');
    const studio = getKv('unified_studio_state');
    const persist = () => {
      setKv(STORY_PROVIDER_KEY, next);
      setKv(LEGACY_DISABLED_KEYS.story, !next.enabled);
      if (studio && typeof studio === 'object' && studio.pluginRegistry) {
        let reg = ensurePluginRegistry(studio);
        if (reg.plugins?.[STORY_PLUGIN_ID]) {
          const toggled = togglePluginEnabled(reg, STORY_PLUGIN_ID, next.enabled);
          if (toggled.ok) reg = toggled.registry;
          if (reg.plugins[STORY_PLUGIN_ID].params?.version) {
            const verOut = setPluginParam(reg, STORY_PLUGIN_ID, 'version', next.version);
            if (verOut.ok) reg = verOut.registry;
          }
          setKv('unified_studio_state', { ...studio, pluginRegistry: reg });
        }
      }
    };
    if (typeof transaction === 'function') transaction(persist);
    else persist();
    const gate = evaluateProviderGate(next, STORY_PROCESS_MODULE_VERSION, ['resolve', 'plan', 'apply', 'update']);
    return sendJson(response, 200, {
      ok: true,
      provider: next,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: STORY_PROCESS_MODULE_VERSION,
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/resolve') {
    const body = await readBody(request);
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const provider = storyProviderState(getKv);
    const studioState = getKv('unified_studio_state');
    const res = resolveStoryWorkbench(sp, {
      observer: String(body?.observer || 'author'),
      actorId: String(body?.actorId || ''),
      branch: String(body?.branch || ''),
      purpose: String(body?.purpose || 'inspect'),
      providerState: provider,
      studioState,
    });
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (res.code === 'PROVIDER_VERSION_MISMATCH' ? 409 : 400));
    const reason = !res.ok && (res.code === 'PROVIDER_DISABLED' || res.code === 'PROVIDER_VERSION_MISMATCH')
      ? evaluateProviderGate(provider, STORY_PROCESS_MODULE_VERSION, ['resolve']).reason
      : res.reason;
    return sendJson(response, status, {
      ...res,
      ...(reason ? { reason } : {}),
      epoch: runEpoch(ctx),
      projectId: activeProjectId(getKv),
      historySummary: res.ok && String(body?.observer || 'author') === 'author'
        ? sp.history.map((h) => ({ snapId: h.snapId, rev: h.rev, reason: h.reason })).reverse()
        : [],
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/plan') {
    const body = await readBody(request);
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const provider = storyProviderState(getKv);
    const observer = String(body?.observer || 'author');
    let patch = body?.patch || {};
    if (patch?.op === 'adopt_activity_event') {
      if (observer !== 'author') {
        return sendJson(response, 403, {
          ok: false,
          code: 'FORBIDDEN_OBSERVER',
          observer,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const eventId = String(patch.eventId || '').trim();
      const version = Number(patch.version);
      if (!eventId || !Number.isSafeInteger(version) || version < 1) {
        return sendJson(response, 400, {
          ok: false,
          code: 'INVALID_ACTIVITY_EVENT_REF',
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const studioState = getKv('unified_studio_state');
      const candidates = projectActivityEventCandidates(studioState, {
        observer: 'author',
        preset: sp.preset,
        storyState: sp,
      });
      const candidate = candidates.find((c) => c.eventId === eventId && c.version === version);
      const built = buildAdoptActivityEventPatch(candidate, sp);
      if (!built.ok) {
        const errStatus = built.code === 'ACTIVITY_EVENT_NOT_FOUND' ? 404
          : (built.code === 'ALREADY_ADOPTED' ? 409 : 400);
        return sendJson(response, errStatus, {
          ...built,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      patch = built.patch;
    } else if (patch?.op === 'adopt_life_event') {
      if (observer !== 'author') {
        return sendJson(response, 403, {
          ok: false,
          code: 'FORBIDDEN_OBSERVER',
          observer,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const actorId = String(patch.actorId || '').trim();
      const eventId = String(patch.eventId || '').trim();
      const sourceRev = String(patch.sourceRev || '').trim();
      const branch = String(patch.branch || '').trim();
      if (!actorId || !eventId) {
        return sendJson(response, 400, {
          ok: false,
          code: 'INVALID_LIFE_EVENT_REF',
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const studioState = getKv('unified_studio_state');
      const liveCheck = verifyLifeEventSourceCurrent(studioState, {
        type: 'life_event',
        actorId,
        eventId,
        sourceRev: sourceRev || 'check',
        branch,
      }, { preset: sp.preset, expectedBranch: branch });
      if (!liveCheck.ok && (sourceRev || liveCheck.code !== 'LIFE_EVENT_STALE')) {
        const errStatus = (liveCheck.code === 'LIFE_ACTOR_NOT_FOUND' || liveCheck.code === 'LIFE_EVENT_NOT_FOUND') ? 404
          : (liveCheck.code === 'LIFE_EVENT_NOT_PUBLIC' ? 403
            : ((liveCheck.code === 'LIFE_EVENT_BRANCH_MISMATCH' || liveCheck.code === 'LIFE_EVENT_STALE') ? 409 : 400));
        return sendJson(response, errStatus, {
          ...liveCheck,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const candidates = projectLifeEventCandidates(studioState, {
        observer: 'author',
        actorId,
        preset: sp.preset,
        storyState: sp,
        branch,
      });
      const candidate = candidates.find((c) => c.eventId === eventId && (!sourceRev || c.sourceRev === sourceRev));
      if (!candidate) {
        const fallbackCheck = verifyLifeEventSourceCurrent(studioState, {
          type: 'life_event',
          actorId,
          eventId,
          sourceRev: sourceRev || 'missing',
          branch,
        }, { preset: sp.preset, expectedBranch: branch });
        const errCode = fallbackCheck.ok ? 'LIFE_EVENT_NOT_FOUND' : fallbackCheck.code;
        const errStatus = (errCode === 'LIFE_ACTOR_NOT_FOUND' || errCode === 'LIFE_EVENT_NOT_FOUND') ? 404
          : (errCode === 'LIFE_EVENT_NOT_PUBLIC' ? 403
            : ((errCode === 'LIFE_EVENT_BRANCH_MISMATCH' || errCode === 'LIFE_EVENT_STALE') ? 409 : 400));
        return sendJson(response, errStatus, {
          ...(fallbackCheck.ok ? { ok: false, code: 'LIFE_EVENT_NOT_FOUND' } : fallbackCheck),
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const built = buildAdoptLifeEventPatch(candidate, sp, { expectedBranch: branch });
      if (!built.ok) {
        const errStatus = (built.code === 'ALREADY_ADOPTED' || built.code === 'LIFE_EVENT_BRANCH_MISMATCH') ? 409
          : (built.code === 'LIFE_EVENT_NOT_PUBLIC' ? 403
            : ((built.code === 'LIFE_EVENT_NOT_FOUND' || built.code === 'LIFE_ACTOR_NOT_FOUND') ? 404 : 400));
        return sendJson(response, errStatus, {
          ...built,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      patch = built.patch;
    } else if (patch?.op === 'set_story_factors' && !Array.isArray(patch.factors)) {
      if (observer !== 'author') {
        return sendJson(response, 403, {
          ok: false,
          code: 'FORBIDDEN_OBSERVER',
          observer,
          epoch: runEpoch(ctx),
          projectId: activeProjectId(getKv),
        });
      }
      const sourceInput = patch.styleEffect || patch.factorsInput || patch.input || {};
      const compiled = compileStoryFactors(sourceInput, loadStoryGrammarModule(), {
        seed: patch.seed ?? body?.seed ?? 'story-factors-plan-v1',
        count: patch.count,
      });
      patch = {
        op: 'set_story_factors',
        factors: compiled.factors,
        ...(patch.mode === 'merge' ? { mode: 'merge' } : {}),
      };
    }
    const res = planStoryEdit(sp, patch, {
      expectedStoryRev: body?.expectedStoryRev || null,
      observer,
      providerState: provider,
      seed: String(body?.seed || 'story-plan-v1'),
    });
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (res.code === 'STALE_STORY_PROCESS' || res.code === 'PROVIDER_VERSION_MISMATCH' ? 409
          : (res.code === 'FORBIDDEN_OBSERVER' ? 403 : 400)));
    const reason = !res.ok && (res.code === 'PROVIDER_DISABLED' || res.code === 'PROVIDER_VERSION_MISMATCH')
      ? evaluateProviderGate(provider, STORY_PROCESS_MODULE_VERSION, ['plan']).reason
      : res.reason;
    return sendJson(response, status, { ...res, ...(reason ? { reason } : {}), epoch: runEpoch(ctx), projectId: activeProjectId(getKv) });
  }

  if (method === 'POST' && pathname === '/api/story-process/apply') {
    const body = await readBody(request);
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const provider = storyProviderState(getKv);
    const currentProjectId = activeProjectId(getKv);
    const currentEpoch = runEpoch(ctx);
    const currentRev = storyProcessRevision(sp);

    // 1. Authorization check first: unauthorized callers must never replay receipts or mutate state.
    if (body?.authorization?.observer !== 'author') {
      return sendJson(response, 403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
        epoch: currentEpoch,
        projectId: currentProjectId,
      });
    }

    // 2. Require explicit current projectId and epoch before command replay or plan execution.
    const reqProjectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    const reqEpoch = typeof body?.epoch === 'string' ? body.epoch.trim() : '';
    if (!reqProjectId) {
      return sendJson(response, 400, {
        ok: false,
        code: 'PROJECT_ID_REQUIRED',
        epoch: currentEpoch,
        projectId: currentProjectId,
      });
    }
    if (reqProjectId !== currentProjectId) {
      return sendJson(response, 409, {
        ok: false,
        code: 'STALE_PROJECT',
        expectedProjectId: currentProjectId,
        projectId: reqProjectId,
        epoch: currentEpoch,
      });
    }
    if (!reqEpoch) {
      return sendJson(response, 400, {
        ok: false,
        code: 'EPOCH_REQUIRED',
        epoch: currentEpoch,
        projectId: currentProjectId,
      });
    }
    if (reqEpoch !== currentEpoch) {
      return sendJson(response, 409, {
        ok: false,
        code: 'STALE_RUN',
        expectedEpoch: currentEpoch,
        epoch: reqEpoch,
        projectId: currentProjectId,
      });
    }

    // 3. Validate commandId and fingerprint the COMPLETE security-relevant request payload
    //    (including projectId, epoch, expectedStoryRev, authorization, providerId/version, and full plan).
    const commandId = String(body?.commandId || '').trim();
    const fingerprintPayload = {
      commandId,
      projectId: reqProjectId,
      epoch: reqEpoch,
      expectedStoryRev: body?.expectedStoryRev ?? null,
      authorization: body?.authorization ?? null,
      plan: body?.plan ?? null,
    };
    const commandCheck = commandId
      ? checkTurn(ctx, currentProjectId, fingerprintPayload, 'story-process-receipt-v1')
      : { error: 'INVALID_COMMAND_ID' };
    if (commandCheck?.error) {
      return sendJson(response, commandCheck.error === 'INVALID_COMMAND_ID' ? 400 : 409, {
        ok: false,
        code: commandCheck.error,
        epoch: currentEpoch,
        projectId: currentProjectId,
      });
    }

    // 4. Exact command replay happens AFTER current scope/authorization checks and BEFORE expectedStoryRev checks.
    const priorSaved = commandCheck?.prior ? getKv(storyReceiptKey(currentProjectId, commandId)) : null;
    if (commandCheck?.prior && priorSaved?.storyReceipt) {
      return sendJson(response, 200, {
        ok: true,
        replayed: true,
        receipt: priorSaved.storyReceipt,
        turnReceipt: commandCheck.prior,
        storyRev: priorSaved.storyReceipt.afterRev || currentRev,
        currentStoryRev: currentRev,
        rev: sp.rev,
        epoch: currentEpoch,
        projectId: currentProjectId,
      });
    }

    // 5. Execute canonical plan verification + optimistic version check + atomic commit.
    const plannedPatch = body?.plan?.input?.patch;
    if (plannedPatch?.op === 'upsert_fact' && plannedPatch?.source?.type === 'life_event') {
      const studioState = getKv('unified_studio_state');
      const liveCheck = verifyLifeEventSourceCurrent(studioState, plannedPatch.source, {
        preset: sp.preset,
        expectedBranch: String(body?.branch || ''),
      });
      if (!liveCheck.ok) {
        const errStatus = (liveCheck.code === 'LIFE_ACTOR_NOT_FOUND' || liveCheck.code === 'LIFE_EVENT_NOT_FOUND') ? 404
          : (liveCheck.code === 'LIFE_EVENT_NOT_PUBLIC' ? 403
            : ((liveCheck.code === 'LIFE_EVENT_BRANCH_MISMATCH' || liveCheck.code === 'LIFE_EVENT_STALE') ? 409 : 400));
        return sendJson(response, errStatus, {
          ...liveCheck,
          epoch: currentEpoch,
          projectId: currentProjectId,
        });
      }
      const srcActorId = String(plannedPatch.source.actorId || '');
      const srcEventId = String(plannedPatch.source.eventId || '');
      const srcId = String(plannedPatch.source.id || '');
      const duplicate = (sp.fabula || []).some((f) => {
        const existingSrc = f?.source;
        if (!existingSrc || existingSrc.type !== 'life_event') return false;
        if (srcId && existingSrc.id === srcId) return true;
        if (srcActorId && srcEventId && existingSrc.actorId === srcActorId && existingSrc.eventId === srcEventId) return true;
        if (srcActorId && srcEventId && typeof existingSrc.id === 'string'
          && existingSrc.id.startsWith(`${srcActorId}:${srcEventId}@`)) return true;
        return false;
      });
      if (duplicate) {
        return sendJson(response, 409, {
          ok: false,
          code: 'ALREADY_ADOPTED',
          sourceId: srcId,
          epoch: currentEpoch,
          projectId: currentProjectId,
        });
      }
    }
    const res = applyStoryPlan(sp, {
      plan: body?.plan || null,
      commandId,
      expectedStoryRev: body?.expectedStoryRev || null,
      authorization: body?.authorization || null,
      providerState: provider,
    });
    if (res.ok && !res.replayed) {
      const persist = () => {
        setKv('story_process_state', res.state);
        if (commandCheck?.key) {
          persistReceipt(ctx, commandCheck, res.rev, { storyReceipt: res.receipt });
        }
      };
      if (typeof transaction === 'function') transaction(persist);
      else persist();
    }
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (['STALE_STORY_PROCESS', 'COMMAND_CONFLICT', 'PROVIDER_VERSION_MISMATCH', 'PLAN_TAMPERED'].includes(res.code) ? 409
          : (res.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400)));
    const reason = !res.ok && (res.code === 'PROVIDER_DISABLED' || res.code === 'PROVIDER_VERSION_MISMATCH')
      ? evaluateProviderGate(provider, STORY_PROCESS_MODULE_VERSION, ['apply']).reason
      : res.reason;
    return sendJson(response, status, {
      ...res,
      ...(reason ? { reason } : {}),
      state: undefined,
      storyProcess: res.ok ? res.state : undefined,
      epoch: currentEpoch,
      projectId: currentProjectId,
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/export-draft') {
    const body = await readBody(request);
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const draft = compileDirectorDraftFromStory(sp, {
      title: body?.title || '',
      observer: String(body?.observer || 'author'),
      factIds: Array.isArray(body?.factIds) ? body.factIds : null,
      exportMode: typeof body?.exportMode === 'string' ? body.exportMode : null,
    });
    if (!draft.ok) {
      const status = draft.code === 'FORBIDDEN_EXPORT_MODE' ? 403 : 400;
      return sendJson(response, status, draft);
    }
    const basePayload = {
      ...draft,
      projectId: activeProjectId(getKv),
    };
    if (draft.exportMode === 'author_draft') {
      return sendJson(response, 200, {
        ...basePayload,
        preset: storyPreset(getKv),
        epoch: runEpoch(ctx),
      });
    }
    return sendJson(response, 200, basePayload);
  }

  if (method === 'GET' && pathname === '/api/story-process/state') {
    const sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    const actorId = parsedUrl.searchParams.get('actorId') || 'jean';
    return sendJson(response, 200, {
      ok: true,
      storyProcess: sp,
      storyRev: storyProcessRevision(sp),
      rev: sp.rev,
      epoch: runEpoch(ctx),
      projectId: activeProjectId(getKv),
      audit: auditStoryProcess(sp),
      steeringBlock: compileStorySteeringBlock(sp, { activeActorId: actorId }),
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/update') {
    const body = await readBody(request);
    let sp = ensureStoryWorkbenchState(getKv('story_process_state'), storyPreset(getKv));
    let out = { ok: true, state: sp };
    if (body?.op === 'syuzhet') out = setSyuzhetMode(sp, body.mode);
    else if (body?.op === 'foreshadow') out = upsertForeshadow(sp, body);
    else if (body?.op === 'bdi') out = updateCharacterBdi(sp, body);
    else if (body?.op === 'override') out = addAuthorOverride(sp, body.rule);
    else if (body?.op === 'reset') {
      const p = storyPreset(getKv);
      out = { ok: true, state: ensureStoryWorkbenchState(createStoryProcessState(p), p) };
    }
    else return sendJson(response, 400, { ok: false, code: 'INVALID_STORY_OP' });
    if (!out.ok) return sendJson(response, 400, out);
    const nextState = ensureStoryWorkbenchState({ ...out.state, rev: (sp.rev || 1) + 1 }, storyPreset(getKv));
    setKv('story_process_state', nextState);
    return sendJson(response, 200, {
      ok: true,
      storyProcess: nextState,
      storyRev: storyProcessRevision(nextState),
      rev: nextState.rev,
      audit: auditStoryProcess(nextState),
      steeringBlock: compileStorySteeringBlock(nextState, { activeActorId: body?.actorId || body?.id || 'jean' }),
    });
  }

  if (method === 'GET' && pathname === '/api/sim/state') {
    const sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const focusId = parsedUrl.searchParams.get('focusId') || sim.nodes[0]?.id;
    return sendJson(response, 200, { ok: true, sim, focusView: projectNodeFocus(sim, focusId) });
  }

  if (method === 'POST' && pathname === '/api/sim/inject') {
    const body = await readBody(request);
    const gate = evaluateProviderGate(worldProviderStateForSim(getKv), WORLD_EXPECTED_VERSION, ['inject']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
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
    const gate = evaluateProviderGate(worldProviderStateForSim(getKv), WORLD_EXPECTED_VERSION, ['step']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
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
    const modelRegistry = resolveModelProviders(process.env);
    const llmBase = (process.env.P1_LLM_BASE_URL || '').replace(/\/+$/, '');
    const llmKey = process.env.P1_LLM_API_KEY || '';
    const llmModel = String(modelRegistry.providers?.remote_env?.model || process.env.P1_LLM_MODEL || '').trim();
    const authHdr = typeof request.headers.authorization === 'string' && request.headers.authorization.trim()
      ? request.headers.authorization.trim() : (llmKey ? `Bearer ${llmKey}` : '');
    const custom = Boolean(request.headers.authorization?.trim());
    const targetBase = custom && typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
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
    const gate = evaluateProviderGate(worldProviderStateForSim(getKv), WORLD_EXPECTED_VERSION, ['reset']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
    const fresh = createDefaultWorldSim();
    setKv('world_sim_plus_state', fresh);
    return sendJson(response, 200, { ok: true, sim: fresh, focusView: projectNodeFocus(fresh, fresh.nodes[0]?.id) });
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
    const gate = evaluateProviderGate(ocProviderState(getKv), OC_MIND_MODULE_VERSION, ['reset']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
    if (stale(body)) return conflict();
    const rpPreset = getKv('rp_mainline_state')?.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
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
    const gate = evaluateProviderGate(ocProviderState(getKv), OC_MIND_MODULE_VERSION, ['edit']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
    if (stale(body)) return conflict();
    const graph = getOcGraph();
    if (body?.linkedActorId !== undefined) {
      const studio = getKv('unified_studio_state');
      const cards = Object.values(studio?.actors || {});
      const actor = cards.find(a => a.id === body.linkedActorId);
      const link = matchIdentity(actor, cards, graph.nodes.filter(n => n.kind === 'oc'), { requireId: true });
      if (!link || link.id !== body.nodeId || body.expectedRev !== (studio?.studioRev || 0)) {
        return sendJson(response, 409, { ok: false, code: 'STALE_OC_BINDING' });
      }
    }
    const res = applyOcGraphEdit(graph, body || {});
    if (!res.ok) return sendJson(response, 400, res);
    if (typeof transaction === 'function' && ctx.db) {
      transaction(() => {
        if (typeof ctx.withMemorySyncSuppressed === 'function') {
          ctx.withMemorySyncSuppressed(() => setKv('oc_mind_graph_state', res.graph));
        } else {
          setKv('oc_mind_graph_state', res.graph);
        }
        syncOcGraphMemories(ctx.db, res.graph, { wrapTx: false });
      });
    } else {
      setKv('oc_mind_graph_state', res.graph);
    }
    return sendJson(response, 200, res);
  }

  if (method === 'POST' && pathname === '/api/oc-sim/propagate') {
    const body = await readBody(request);
    const gate = evaluateProviderGate(ocProviderState(getKv), OC_MIND_MODULE_VERSION, ['propagate']);
    if (!gate.ok) return sendJson(response, gate.status, gate);
    if (stale(body)) return conflict();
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

  if (method === 'GET' && pathname === '/api/story/grammar-preview') {
    const storyGrammar = loadStoryGrammarModule();
    const inputFactors = {
      pacing: parsedUrl.searchParams.get('pacing') ?? parsedUrl.searchParams.get('pacing_density') ?? undefined,
      dialogueDensity: parsedUrl.searchParams.get('dialogueDensity') ?? parsedUrl.searchParams.get('dialogue_density') ?? undefined,
      detailFocus: parsedUrl.searchParams.get('detailFocus') ?? parsedUrl.searchParams.get('detail_focus') ?? undefined,
    };
    const seed = parsedUrl.searchParams.get('seed') ?? 'preview-seed-1';
    const count = Number(parsedUrl.searchParams.get('count') || 3);
    const compiled = compileStoryFactors(inputFactors, storyGrammar, { seed, count });
    return sendJson(response, compiled.ok ? 200 : 400, {
      ...compiled,
      readOnly: true,
      provider: 'story-grammar',
      version: '1.2.8',
    });
  }

  return false;
}
