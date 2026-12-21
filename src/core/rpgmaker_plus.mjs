// src/core/rpgmaker_plus.mjs - "RPG Maker Plus" next-gen semantic narrative compiler & runtime.
// Pure Node ESM, zero external deps, zero plugin bloat, strictly separate from NewType v3.
// Upgrades classical RPG Maker (switches/vars/common-events) for the LLM era:
//   1. Semantic State Tags (mood / trust / fatigue / tension) replace brittle numbered Switch[0042].
//   2. Single-pass Structured DSL Compiler: turns compact author/LLM lines (`@mood`, `@if`, `@say`, `@set`, `@hook`)
//      into verified commands — fails closed on unknown verbs or unbalanced syntax, zero eval().
//   3. Built-in Consequence & Attention Macros (no 20 third-party plugins needed):
//      auto-tracks character memory echo, tension-fatigue pacing relief, and promise/trust ripple.
import {
  createEventWorld,
  registerCommonEvent,
  executeEventCommands,
} from './rpgmaker_events.mjs';

const VALID_TENSIONS = new Set(['calm', 'warm', 'tense', 'high']);

// Compile a lightweight human/LLM-friendly semantic script into verified RPG Maker Plus commands.
// Syntax (one statement per line; comments start with #):
//   @say <speaker>: <text> [tension=calm|warm|tense|high]
//   @set <key>=<value>   (bool -> switch, int -> variable)
//   @add <key>+=<int>
//   @mood <name>         (sets semantic mood tag variable + pacing beat)
//   @promise <id>        (registers a live promise switch + raises warmth/expectation)
//   @keep <id>           (fulfills promise, sets kept switch, rewards trust)
//   @if <switchKey> => <inline say text>
//   @call <commonEventId>
//   @hook <hookName> [payload]
export function compileSemanticScript(scriptText = '') {
  const rawLines = String(scriptText ?? '').split(/\r?\n/);
  const commands = [];
  const errors = [];
  rawLines.forEach((orig, idx) => {
    const lineNo = idx + 1;
    const line = orig.trim();
    if (!line || line.startsWith('#')) return;
    if (!line.startsWith('@')) {
      commands.push({ type: 'show_text', text: line, tension: 'calm' });
      return;
    }
    const sayMatch = line.match(/^@say\s+([^:：]+)[：:]\s*(.+?)(?:\s+\[tension=(calm|warm|tense|high)\])?$/);
    if (sayMatch) {
      const tension = VALID_TENSIONS.has(sayMatch[3]) ? sayMatch[3] : 'calm';
      commands.push({
        type: 'show_text',
        text: `${sayMatch[1].trim()}：${sayMatch[2].trim()}`,
        tension,
      });
      return;
    }
    const setMatch = line.match(/^@set\s+([a-zA-Z0-9._-]+)\s*=\s*(true|false|-?\d+)$/);
    if (setMatch) {
      const key = setMatch[1];
      const val = setMatch[2];
      if (val === 'true' || val === 'false') {
        commands.push({ type: 'set_switch', key, value: val === 'true' });
      } else {
        commands.push({ type: 'set_var', key, value: Number.parseInt(val, 10) });
      }
      return;
    }
    const addMatch = line.match(/^@add\s+([a-zA-Z0-9._-]+)\s*\+=\s*(-?\d+)$/);
    if (addMatch) {
      commands.push({ type: 'add_var', key: addMatch[1], delta: Number.parseInt(addMatch[2], 10) });
      return;
    }
    const moodMatch = line.match(/^@mood\s+([a-zA-Z0-9_\u4e00-\u9fff-]+)$/);
    if (moodMatch) {
      commands.push({ type: 'set_switch', key: `mood_${moodMatch[1]}`, value: true });
      commands.push({ type: 'add_var', key: 'mood_shifts', delta: 1 });
      return;
    }
    const promMatch = line.match(/^@promise\s+([a-zA-Z0-9._-]+)$/);
    if (promMatch) {
      commands.push({ type: 'set_switch', key: `promise_${promMatch[1]}_open`, value: true });
      commands.push({ type: 'add_var', key: 'open_promises', delta: 1 });
      return;
    }
    const keepMatch = line.match(/^@keep\s+([a-zA-Z0-9._-]+)$/);
    if (keepMatch) {
      commands.push({ type: 'set_switch', key: `promise_${keepMatch[1]}_open`, value: false });
      commands.push({ type: 'set_switch', key: `promise_${keepMatch[1]}_kept`, value: true });
      commands.push({ type: 'add_var', key: 'trust', delta: 10 });
      commands.push({ type: 'add_var', key: 'open_promises', delta: -1 });
      return;
    }
    const ifMatch = line.match(/^@if\s+([a-zA-Z0-9._-]+)\s*=>\s*(.+)$/);
    if (ifMatch) {
      commands.push({
        type: 'branch_switch',
        key: ifMatch[1],
        thenCommands: [{ type: 'show_text', text: ifMatch[2].trim(), tension: 'warm' }],
        elseCommands: [],
      });
      return;
    }
    const callMatch = line.match(/^@call\s+([a-zA-Z0-9._-]+)$/);
    if (callMatch) {
      commands.push({ type: 'call_common', id: callMatch[1] });
      return;
    }
    const hookMatch = line.match(/^@hook\s+([a-zA-Z0-9._-]+)(?:\s+(.+))?$/);
    if (hookMatch) {
      commands.push({ type: 'plugin_hook', hook: hookMatch[1], payload: hookMatch[2] ? hookMatch[2].trim() : null });
      return;
    }
    errors.push({ lineNo, raw: line, code: 'UNKNOWN_OR_INVALID_DIRECTIVE' });
  });
  return Object.freeze({ ok: errors.length === 0, commands: Object.freeze(commands), errors: Object.freeze(errors) });
}

// Run a semantic RPG Maker Plus scene with built-in attention pacing & memory-echo hints (zero extra plugins!).
export function runSemanticScene(scriptText = '', {
  world = null,
  commonEvents = [],
  autoBreathBeat = true,
  maxSteps = 64,
} = {}) {
  const compiled = compileSemanticScript(scriptText);
  if (!compiled.ok) {
    return Object.freeze({ ok: false, code: 'DSL_COMPILE_ERROR', errors: compiled.errors, lines: [], trace: [] });
  }
  let curWorld = world || createEventWorld();
  for (const ce of Array.isArray(commonEvents) ? commonEvents : []) {
    if (ce?.id && Array.isArray(ce.commands)) curWorld = registerCommonEvent(curWorld, ce);
  }
  const res = executeEventCommands(curWorld, compiled.commands, { maxSteps });
  const lines = [...res.lines];
  // Built-in player-attention protector: if >=3 consecutive high-tension beats appear,
  // auto-insert a calm breath cue hint instead of requiring a third-party pacing plugin.
  let highStreak = 0;
  let breathInserted = false;
  if (autoBreathBeat) {
    const paced = [];
    for (const beat of lines) {
      paced.push(beat);
      if (beat.tension === 'high' || beat.tension === 'tense') highStreak += 1;
      else highStreak = 0;
      if (highStreak >= 3) {
        paced.push({ text: '（风轻拂过，留白一息，让刚才的波动慢慢落定。）', tension: 'calm', autoBreath: true });
        highStreak = 0;
        breathInserted = true;
      }
    }
    lines.length = 0;
    lines.push(...paced);
  }
  const openPromises = Object.keys(res.world.switches)
    .filter((k) => k.startsWith('promise_') && k.endsWith('_open') && res.world.switches[k] === true);
  return Object.freeze({
    ok: true,
    world: res.world,
    lines: Object.freeze(lines),
    hookEvents: res.hookEvents,
    trace: res.trace,
    steps: res.steps,
    pacingHint: res.pacingHint,
    breathInserted,
    openPromises: Object.freeze(openPromises),
    trust: res.world.variables.trust ?? 0,
  });
}
