// src/core/rpgmaker_events.mjs - Lightweight RPG-Maker-inspired Event / Switch / Variable / CommonEvent / Plugin Hook engine.
// Pure Node ESM, zero external deps, immutable state snapshots, strictly decoupled from NewType v3.
// Grounds story pacing & player attention in 4 classical primitives:
//   Switches (boolean flags) | Variables (integer counters) | CommonEvents (reusable event macros) | Plugins (hook slots).

const MAX_COMMANDS_PER_RUN = 64;
const ALLOWED_CMD_TYPES = new Set([
  'set_switch', 'set_var', 'add_var', 'show_text', 'branch_switch', 'call_common', 'plugin_hook',
]);

export function createEventWorld({ switches = {}, variables = {}, commonEvents = {}, plugins = [] } = {}) {
  return Object.freeze({
    switches: Object.freeze({ ...switches }),
    variables: Object.freeze({ ...variables }),
    commonEvents: Object.freeze({ ...commonEvents }),
    plugins: Object.freeze([...plugins]),
  });
}

export function registerCommonEvent(world, { id, commands = [], trigger = 'manual' } = {}) {
  const key = String(id || '').trim();
  if (!key) throw new Error('EMPTY_COMMON_EVENT_ID');
  const next = { ...world.commonEvents, [key]: Object.freeze({ id: key, trigger, commands: Object.freeze([...commands]) }) };
  return Object.freeze({ ...world, commonEvents: Object.freeze(next) });
}

export function registerEventPlugin(world, plugin) {
  if (!plugin || typeof plugin.id !== 'string' || !plugin.id.trim()) throw new Error('INVALID_PLUGIN');
  const kept = world.plugins.filter((p) => p.id !== plugin.id);
  return Object.freeze({ ...world, plugins: Object.freeze([...kept, Object.freeze({ ...plugin })]) });
}

// Run a command list deterministically with a strict step cap (prevents infinite common-event loops).
// Returns updated world + ordered output dialogue beats + attention pacing hints.
export function executeEventCommands(world, commands = [], { maxSteps = MAX_COMMANDS_PER_RUN } = {}) {
  const switches = { ...world.switches };
  const variables = { ...world.variables };
  const lines = [];
  const trace = [];
  const hookEvents = [];
  const cap = Math.max(1, Math.min(MAX_COMMANDS_PER_RUN, Number(maxSteps) || MAX_COMMANDS_PER_RUN));
  let steps = 0;

  const runList = (list) => {
    for (const cmd of Array.isArray(list) ? list : []) {
      if (steps >= cap) {
        trace.push({ type: 'STEP_CAP_REACHED', cap });
        return;
      }
      if (!cmd || !ALLOWED_CMD_TYPES.has(cmd.type)) {
        trace.push({ type: 'SKIP_UNKNOWN_CMD', raw: cmd?.type ?? null });
        continue;
      }
      steps += 1;
      if (cmd.type === 'set_switch') {
        switches[String(cmd.key)] = Boolean(cmd.value);
        trace.push({ type: 'set_switch', key: String(cmd.key), value: Boolean(cmd.value) });
      } else if (cmd.type === 'set_var') {
        const val = Math.trunc(Number(cmd.value) || 0);
        variables[String(cmd.key)] = val;
        trace.push({ type: 'set_var', key: String(cmd.key), value: val });
      } else if (cmd.type === 'add_var') {
        const nextVal = (variables[String(cmd.key)] ?? 0) + Math.trunc(Number(cmd.delta) || 0);
        variables[String(cmd.key)] = nextVal;
        trace.push({ type: 'add_var', key: String(cmd.key), value: nextVal });
      } else if (cmd.type === 'show_text') {
        lines.push({ text: String(cmd.text ?? ''), tension: String(cmd.tension ?? 'calm') });
        trace.push({ type: 'show_text', tension: String(cmd.tension ?? 'calm') });
      } else if (cmd.type === 'branch_switch') {
        const flag = Boolean(switches[String(cmd.key)]);
        trace.push({ type: 'branch_switch', key: String(cmd.key), taken: flag ? 'then' : 'else' });
        runList(flag ? cmd.thenCommands : cmd.elseCommands);
      } else if (cmd.type === 'call_common') {
        const ce = world.commonEvents[String(cmd.id)];
        if (ce) {
          trace.push({ type: 'call_common', id: ce.id });
          runList(ce.commands);
        } else {
          trace.push({ type: 'MISSING_COMMON_EVENT', id: String(cmd.id) });
        }
      } else if (cmd.type === 'plugin_hook') {
        const hookName = String(cmd.hook || '').trim();
        for (const p of world.plugins) {
          if (p.enabled === false || !Array.isArray(p.hooks) || !p.hooks.includes(hookName)) continue;
          const ev = { pluginId: p.id, hook: hookName, payload: cmd.payload ?? null };
          hookEvents.push(ev);
          trace.push({ type: 'plugin_hook', ...ev });
        }
      }
    }
  };

  runList(commands);
  const nextWorld = Object.freeze({
    switches: Object.freeze(switches),
    variables: Object.freeze(variables),
    commonEvents: world.commonEvents,
    plugins: world.plugins,
  });
  const highBeats = lines.filter((l) => l.tension === 'high').length;
  const pacingHint = lines.length >= 4 && highBeats === lines.length
    ? 'ALL_HIGH_TENSION_FATIGUE'
    : (lines.length >= 4 && highBeats === 0 ? 'CALM_SLICE_OF_LIFE' : 'BALANCED_PACING');
  return Object.freeze({ ok: true, world: nextWorld, lines, hookEvents, trace, steps, pacingHint });
}
