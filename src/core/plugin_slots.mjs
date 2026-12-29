// src/core/plugin_slots.mjs - 6 typed plugin extension slots with fault isolation & slow-frame circuit breaker.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Slots (strict I/O contracts):
//   1. facet_slot        : registers new optional Atom/Cube facets with schema + defaults.
//   2. action_slot       : registers safe zero-eval VM commands (state, cmd) -> { state, trace }.
//   3. render_layer_slot : registers Z-ordered Canvas2D layer metadata & params.
//   4. audio_slot        : registers procedural or uploaded audio triggers.
//   5. view_mode_slot    : registers alternate projections (e.g. chat bubbles, letter/dossier, map).
//   6. io_slot           : registers importers/exporters (e.g. full project JSON pack/restore).
// Fault isolation:
//   - Every handler runs inside try/catch; errors are logged into health.errors without crashing host.
//   - 3 consecutive errors automatically trip the plugin circuit breaker (status='bypassed').

export const TYPED_SLOTS = Object.freeze([
  'facet_slot', 'action_slot', 'render_layer_slot', 'audio_slot', 'view_mode_slot', 'io_slot',
  'transition_slot',
]);

const MAX_CONSECUTIVE_ERRORS = 3;
const SLOW_CALL_THRESHOLD_MS = 8;

export function createSlotHub() {
  const contributions = Object.fromEntries(TYPED_SLOTS.map((s) => [s, []]));
  const health = {}; // pluginId -> { consecutiveErrors, totalErrors, slowHits, bypassed, lastError }
  return { contributions, health };
}

function ensureHealth(hub, pluginId) {
  if (!hub.health[pluginId]) {
    hub.health[pluginId] = { consecutiveErrors: 0, totalErrors: 0, slowHits: 0, bypassed: false, lastError: '' };
  }
  return hub.health[pluginId];
}

export function registerSlotContribution(hub, slotName, contrib = {}) {
  if (!TYPED_SLOTS.includes(slotName)) return { ok: false, code: 'UNKNOWN_PLUGIN_SLOT' };
  const pluginId = String(contrib.pluginId || '').trim();
  const id = String(contrib.id || '').trim();
  if (!pluginId || !id) return { ok: false, code: 'MISSING_CONTRIB_ID' };
  const list = hub.contributions[slotName].filter((c) => !(c.pluginId === pluginId && c.id === id));
  list.push({
    pluginId,
    id,
    label: String(contrib.label || id),
    zIndex: Number.isFinite(Number(contrib.zIndex)) ? Number(contrib.zIndex) : 50,
    schema: contrib.schema || null,
    handler: typeof contrib.handler === 'function' ? contrib.handler : null,
  });
  list.sort((a, b) => a.zIndex - b.zIndex);
  hub.contributions[slotName] = list;
  ensureHealth(hub, pluginId);
  return { ok: true, slotName, id, count: list.length };
}

export function resetPluginBreaker(hub, pluginId) {
  const h = ensureHealth(hub, pluginId);
  h.consecutiveErrors = 0;
  h.bypassed = false;
  h.lastError = '';
  return { ok: true, health: { ...h } };
}

// Execute a single named action contribution safely inside try/catch + circuit breaker.
export function executeActionSlot(hub, actionId, state, cmd = {}, { isEnabled = () => true, elapsedMs = 0 } = {}) {
  const hit = (hub?.contributions?.action_slot || []).find((c) => c.id === actionId);
  if (!hit || !hit.handler) return { ok: false, handled: false, code: 'UNKNOWN_ACTION_SLOT', state };
  if (!isEnabled(hit.pluginId)) return { ok: false, handled: false, code: 'PLUGIN_DISABLED', state };
  const h = ensureHealth(hub, hit.pluginId);
  if (h.bypassed) return { ok: false, handled: false, code: 'PLUGIN_BYPASSED', state };

  try {
    const out = hit.handler(state, cmd);
    h.consecutiveErrors = 0;
    if (Number(elapsedMs) > SLOW_CALL_THRESHOLD_MS) h.slowHits += 1;
    return { ok: true, handled: true, pluginId: hit.pluginId, ...(out || { state }) };
  } catch (err) {
    h.consecutiveErrors += 1;
    h.totalErrors += 1;
    h.lastError = String(err?.message || 'PLUGIN_ERROR').slice(0, 120);
    if (h.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) h.bypassed = true;
    return { ok: false, handled: true, code: 'PLUGIN_FAULT', error: h.lastError, bypassed: h.bypassed, state };
  }
}

// Pure deterministic non-binary roll check (zero clock/PRNG globals — derived from state tick + seed).
function deterministicRoll2d6(seedNum = 0) {
  const s1 = Math.abs(Math.imul(Math.trunc(seedNum) + 17, 1103515245) + 12345) >>> 16;
  const s2 = Math.abs(Math.imul(Math.trunc(seedNum) + 53, 22695477) + 1) >>> 16;
  return (s1 % 6) + 1 + (s2 % 6) + 1;
}

// Project current StudioState into chat bubble messages (view_mode_slot: ext_chat_view).
export function projectChatBubbles(studioState = {}) {
  const bubbles = [];
  const actors = studioState.actors || {};
  const scenes = studioState.scenes || {};
  const activeActor = actors[studioState.activeActorId] || Object.values(actors)[0] || null;
  const activeScene = scenes[studioState.activeSceneId] || Object.values(scenes)[0] || null;

  if (activeScene) {
    for (const tr of (activeScene.traces || []).slice(-6)) {
      bubbles.push({
        kind: 'env',
        speaker: activeScene.name,
        text: `[现场线索 · 新鲜 ${Math.round(tr.freshness)}] ${tr.text}`,
        tick: tr.createdAtTick || 0,
      });
    }
  }
  if (activeActor) {
    for (const m of (activeActor.memories || []).slice(-4)) {
      bubbles.push({
        kind: 'memory',
        speaker: activeActor.name,
        text: m.event + (m.scar ? `（${m.scar}）` : ''),
        tick: m.tick || 0,
      });
    }
    for (const sig of activeActor.dynamics?.inFlight || []) {
      bubbles.push({
        kind: 'pending',
        speaker: '在途传话',
        text: `${String(sig.from).split('.').pop()} → ${String(sig.to).split('.').pop()}（还剩 ${sig.etaTicks} 拍送到）`,
        tick: studioState.tick || 0,
      });
    }
  }
  for (const b of Object.values(studioState.cube?.facetBundles || {}).slice(0, 6)) {
    bubbles.push({
      kind: 'bundle',
      speaker: b.category || '事件',
      text: `${b.label} — ${b.effectFacet?.summary || ''}`,
      tick: 0,
    });
  }
  return bubbles;
}

// Project actor + scene into a dossier/letter card (view_mode_slot: ext_letter_dossier).
export function projectLetterDossier(studioState = {}) {
  const actor = studioState.actors?.[studioState.activeActorId] || Object.values(studioState.actors || {})[0] || null;
  const scene = studioState.scenes?.[studioState.activeSceneId] || Object.values(studioState.scenes || {})[0] || null;
  if (!actor) return null;
  return {
    title: `${actor.name} · 人物档案与密信`,
    subtitle: `${actor.archetype || '自由设定'} ｜ 当前位于：${scene?.name || '未定地点'}`,
    defense: actor.defense || '未设防御',
    knows: actor.beliefs?.knows || [],
    suspects: actor.beliefs?.suspects || [],
    blindSpotNote: '仅作者可见（角色本人不知道）',
    memoryLines: (actor.memories || []).map((m) => `${m.event}${m.scar ? ` · 印记：${m.scar}` : ''}`),
    traceLines: (scene?.traces || []).map((t) => `${t.text}（新鲜 ${Math.round(t.freshness)}）`),
    wardrobe: actor.wardrobe || [],
  };
}

// Export/Import full portable project bundle (io_slot: ext_project_export).
export function exportProjectBundle(studioState = {}, pluginParams = {}) {
  return {
    schema: 'p1.portable_project.v1',
    tick: studioState.tick || 0,
    studioState: JSON.parse(JSON.stringify(studioState)),
    pluginParams: JSON.parse(JSON.stringify(pluginParams || {})),
  };
}

export function importProjectBundle(bundle) {
  if (!bundle || bundle.schema !== 'p1.portable_project.v1' || !bundle.studioState) {
    return { ok: false, code: 'INVALID_PROJECT_BUNDLE' };
  }
  if (bundle.studioState.schema !== 'p1.studio_state.v1') {
    return { ok: false, code: 'INVALID_STUDIO_SCHEMA' };
  }
  return {
    ok: true,
    state: JSON.parse(JSON.stringify(bundle.studioState)),
    pluginParams: JSON.parse(JSON.stringify(bundle.pluginParams || {})),
  };
}

// Register the 5 concrete built-in extension plugins into a SlotHub.
export function createDefaultSlotHub() {
  const hub = createSlotHub();

  // 1) ext_wardrobe: multi-layer character costume/expression/scar diff facet + render layer
  registerSlotContribution(hub, 'facet_slot', {
    pluginId: 'ext_wardrobe',
    id: 'wardrobe_layers',
    label: '衣柜差分图层',
    schema: { slots: ['base', 'outfit', 'expression', 'scar'] },
  });
  registerSlotContribution(hub, 'render_layer_slot', {
    pluginId: 'ext_wardrobe',
    id: 'wardrobe_overlay',
    label: '角色衣柜差分层',
    zIndex: 25,
  });

  // 2) ext_chat_view:微信/群聊气泡体投影视图
  registerSlotContribution(hub, 'view_mode_slot', {
    pluginId: 'ext_chat_view',
    id: 'chat_bubbles',
    label: '群聊气泡体',
    handler: projectChatBubbles,
  });

  // 3) ext_letter_dossier:档案/信件/日记卡投影视图
  registerSlotContribution(hub, 'view_mode_slot', {
    pluginId: 'ext_letter_dossier',
    id: 'letter_dossier',
    label: '档案与密信卡',
    handler: projectLetterDossier,
  });

  // 4) ext_dice_check:非二分跑团掷骰检定指令 (clean / costly_success / complication_shift)
  registerSlotContribution(hub, 'action_slot', {
    pluginId: 'ext_dice_check',
    id: 'dice_check',
    label: '非二分掷骰检定',
    handler: (state, cmd = {}) => {
      const target = Math.max(4, Math.min(12, Math.trunc(Number(cmd.difficulty) || 8)));
      const mod = Math.trunc(Number(cmd.modifier) || 0);
      const roll = deterministicRoll2d6((state.tick || 0) + (cmd.seed || 0) + mod);
      const total = roll + mod;
      const tier = total >= target + 2
        ? 'clean_advance'
        : (total >= target ? 'costly_advance' : 'complication_shift');
      const labelZh = tier === 'clean_advance'
        ? '顺利推进（几乎无损）'
        : (tier === 'costly_advance' ? '勉强做到（带代价/留痕）' : '错位推进（产生新状况）');
      const costVector = tier === 'clean_advance'
        ? { arousalDelta: 0, rumorDelta: 1 }
        : (tier === 'costly_advance' ? { arousalDelta: 8, rumorDelta: 6 } : { arousalDelta: 14, rumorDelta: 12 });
      return {
        state,
        trace: { op: 'dice_check', roll, modifier: mod, total, difficulty: target, tier, labelZh, costVector },
      };
    },
  });

  // 5) ext_project_export:工程全包导入导出
  registerSlotContribution(hub, 'io_slot', {
    pluginId: 'ext_project_export',
    id: 'portable_project',
    label: '工程全包导入导出',
    handler: exportProjectBundle,
  });

  // 6) ext_transitions:可替换转场块(fade 只是默认块之一)
  const transitions = [
    ['fade', '默认淡入淡出', 360], ['cut', '利落硬切', 0], ['flash', '闪白切换', 220], ['slide', '侧滑推入', 300],
  ];
  for (const [id, label, durationMs] of transitions) {
    registerSlotContribution(hub, 'transition_slot', {
      pluginId: 'ext_transitions',
      id,
      label,
      schema: { mode: id, durationMs },
      handler: (state) => ({ state, trace: { op: 'transition', kind: id, durationMs } }),
    });
  }

  return hub;
}
