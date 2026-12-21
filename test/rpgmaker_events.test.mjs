// test/rpgmaker_events.test.mjs - Lightweight RPG-Maker-style Event/Switch/Variable/CommonEvent/PluginHook tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEventWorld,
  registerCommonEvent,
  registerEventPlugin,
  executeEventCommands,
} from '../src/core/rpgmaker_events.mjs';

test('RPGMAKER-1 switches, variables, common events, plugins & pacing hints work deterministically', () => {
  let w = createEventWorld({ switches: { met_amber: false }, variables: { warmth: 1 } });
  w = registerCommonEvent(w, {
    id: 'greet_windblume',
    commands: [
      { type: 'add_var', key: 'warmth', delta: 2 },
      { type: 'show_text', text: '风花节的晨风吹过广场。', tension: 'calm' },
      { type: 'plugin_hook', hook: 'onDialogue', payload: { who: 'Amber' } },
    ],
  });
  w = registerEventPlugin(w, { id: 'p1.sfx', enabled: true, hooks: ['onDialogue'] });
  w = registerEventPlugin(w, { id: 'p1.disabled', enabled: false, hooks: ['onDialogue'] });

  const r = executeEventCommands(w, [
    { type: 'set_switch', key: 'met_amber', value: true },
    {
      type: 'branch_switch',
      key: 'met_amber',
      thenCommands: [{ type: 'call_common', id: 'greet_windblume' }],
      elseCommands: [{ type: 'show_text', text: '无人应答。', tension: 'calm' }],
    },
  ]);

  assert.equal(r.ok, true);
  assert.equal(r.world.switches.met_amber, true);
  assert.equal(r.world.variables.warmth, 3);
  assert.equal(r.lines.length, 1);
  assert.equal(r.hookEvents.length, 1);
  assert.equal(r.hookEvents[0].pluginId, 'p1.sfx');
  assert.equal(r.pacingHint, 'BALANCED_PACING');
});

test('RPGMAKER-2 detects ALL_HIGH_TENSION_FATIGUE and caps runaway recursive common events', () => {
  let w = createEventWorld();
  w = registerCommonEvent(w, {
    id: 'loop_self',
    commands: [
      { type: 'show_text', text: '危机！', tension: 'high' },
      { type: 'call_common', id: 'loop_self' },
    ],
  });
  const r = executeEventCommands(w, [{ type: 'call_common', id: 'loop_self' }], { maxSteps: 10 });
  assert.equal(r.steps, 10);
  assert.ok(r.trace.some((t) => t.type === 'STEP_CAP_REACHED'));
  assert.equal(r.pacingHint, 'ALL_HIGH_TENSION_FATIGUE');
});
