import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  INTENT_CONTAINER_ID,
  INTENT_FRONT_DOOR_CSS,
  createIntentFrontDoor,
  renderInto,
} from '../src/ui/static/intent_front_door.js';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

function createFakeRoot(initialValue = '') {
  const attrs = {};
  const input = { value: initialValue };
  const out = { innerHTML: '', textContent: '' };
  const label = { textContent: '' };
  const applyBtn = { disabled: true };
  const undoBtn = { disabled: true };
  const handlers = new Map();
  let initialized = false;
  return {
    attributes: attrs,
    get innerHTML() {
      return out.innerHTML;
    },
    set innerHTML(val) {
      out.innerHTML = val;
      initialized = true;
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => attrs[k],
    querySelector: (sel) => {
      if (!initialized) return null;
      if (sel === '[data-ifd-input="1"]') return input;
      if (sel === '[data-ifd-out="1"]') return out;
      if (sel === '[data-ifd-state-label="1"]') return label;
      if (sel === '[data-ifd-action="apply"]') return applyBtn;
      if (sel === '[data-ifd-action="undo"]') return undoBtn;
      return null;
    },
    addEventListener: (ev, fn) => handlers.set(ev, fn),
    _input: input,
    _out: out,
    _applyBtn: applyBtn,
    _undoBtn: undoBtn,
  };
}

const SAMPLE_STEPS = [
  { step: 'coordinates', ok: true, committed: true, planId: 'acp_1', commandId: 'ui_1:pipe:coord' },
  { step: 'modes', ok: true, committed: true, planId: 'mp_1', commandId: 'ui_1:pipe:mode' },
  { step: 'puppet', ok: true, committed: true, planId: 'pr_1', commandId: 'ui_1:pipe:puppet' },
];

const SAMPLE_SUBJECTS = [
  { kind: 'actor', id: 'oc_wendy', name: '温迪' },
  { kind: 'scene', id: 'sc_tavern', name: '酒馆' },
];

const SAMPLE_ASSETS = [
  { assetId: 'ast_1', url: '/assets/wendy_1.png', filename: 'wendy_1.png', mime: 'image/png' },
  { assetId: 'ast_2', url: '/assets/wendy_2.png', filename: 'wendy_2.png', mime: 'image/png' },
];

function mockContextResponse(url) {
  if (url === '/api/subjects') {
    return { ok: true, status: 200, json: async () => ({ ok: true, subjects: SAMPLE_SUBJECTS }) };
  }
  if (url === '/api/assets/audit') {
    return { ok: true, status: 200, json: async () => ({ ok: true, index: SAMPLE_ASSETS, referenced: [] }) };
  }
  return null;
}

test('plan is read-only and never calls /intent/apply', async () => {
  const root = createFakeRoot();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    const ctxRes = mockContextResponse(url);
    if (ctxRes) return ctxRes;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        previewOnly: true,
        planId: 'int_abc',
        plan: { planId: 'int_abc', intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' } },
        intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' },
        steps: SAMPLE_STEPS,
      }),
    };
  };
  const door = createIntentFrontDoor(root, { fetchImpl, makeCommandId: () => 'ui_test_01' });
  assert.equal(door.containerId, INTENT_CONTAINER_ID);
  assert.equal(root.getAttribute('data-intent-state'), 'idle');

  const res = await door.plan('把温迪黄昏的立绘组合成木偶');
  assert.equal(res.ok, true);
  assert.equal(root.getAttribute('data-intent-state'), 'planned');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, '/api/subject/intent/plan');
  assert.equal(calls.some((c) => c.url.includes('/intent/apply')), false);
  assert.match(root._out.innerHTML, /oc_wendy/);
  assert.match(root._out.innerHTML, /portrait/);
  assert.match(root._out.innerHTML, /dusk/);
});

test('apply transitions to applied with three-step receipts; undo transitions to undone', async () => {
  const root = createFakeRoot();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    const ctxRes = mockContextResponse(url);
    if (ctxRes) return ctxRes;
    if (url === '/api/subject/intent/plan') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          previewOnly: true,
          planId: 'int_xyz',
          plan: { planId: 'int_xyz', intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' } },
          intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' },
          steps: SAMPLE_STEPS,
        }),
      };
    }
    if (url === '/api/subject/intent/apply') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          replayed: false,
          receipt: {
            commandId: body.commandId,
            intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' },
            steps: SAMPLE_STEPS,
          },
        }),
      };
    }
    if (url === '/api/subject/intent/undo') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          receipt: { commandId: body.commandId, undone: true },
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const door = createIntentFrontDoor(root, { fetchImpl, makeCommandId: () => 'ui_flow_99' });
  await door.plan('把温迪黄昏的立绘组合成木偶');
  const app = await door.apply();
  assert.equal(app.ok, true);
  assert.equal(root.getAttribute('data-intent-state'), 'applied');
  assert.match(root._out.innerHTML, /coordinates/);
  assert.match(root._out.innerHTML, /modes/);
  assert.match(root._out.innerHTML, /puppet/);
  assert.equal(root._undoBtn.disabled, false);

  const und = await door.undo();
  assert.equal(und.ok, true);
  assert.equal(root.getAttribute('data-intent-state'), 'undone');
  assert.match(root._out.innerHTML, /已撤销/);
  const undoCall = calls.find((c) => c.url === '/api/subject/intent/undo');
  assert.ok(undoCall);
  assert.equal(undoCall.body.commandId, 'ui_flow_99');
});

test('needsClarify, HTTP 400, and network errors set error state without clearing input', async () => {
  const userText = '把未知角色立绘整理一下';
  const cases = [
    async (url) => mockContextResponse(url) || ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, code: 'NEEDS_CLARIFY', needsClarify: true, candidates: [] }),
    }),
    async (url) => mockContextResponse(url) || ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, code: 'INVALID_PLAN' }),
    }),
    async () => {
      throw new Error('offline');
    },
  ];

  for (const fetchImpl of cases) {
    const root = createFakeRoot();
    const door = createIntentFrontDoor(root, { fetchImpl });
    root._input.value = userText;
    const res = await door.plan();
    assert.equal(res.ok, false);
    assert.equal(root.getAttribute('data-intent-state'), 'error');
    assert.equal(root._input.value, userText);
    assert.equal(door.getState().text, userText);
  }
});

test('renderInto works on injectable root and source enforces theme tokens and line limits', () => {
  const root = createFakeRoot();
  const vm = renderInto(root, { state: 'planned', message: 'ok', text: '温迪', steps: SAMPLE_STEPS });
  assert.equal(vm.state, 'planned');
  assert.equal(root.getAttribute('data-intent-state'), 'planned');

  assert.match(INTENT_FRONT_DOOR_CSS, /var\(--p1-/);
  assert.match(INTENT_FRONT_DOOR_CSS, /#[0-9a-fA-F]{6}/);

  const src = readFileSync(join(ROOT, 'src/ui/static/intent_front_door.js'), 'utf8');
  assert.doesNotMatch(src, /\.remove\s*\(/);
  assert.doesNotMatch(src, /\.removeChild\s*\(/);

  for (const rel of [
    'src/ui/static/intent_front_door.js',
    'test/r9_intent_front_door.test.mjs',
    'src/core/intent_orchestrator.mjs',
    'test/r9_intent_orchestrator.test.mjs',
  ]) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }

  const serverLines = readFileSync(join(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1250, `server has ${serverLines} lines, limit 1250`);
});

test('plan fetches subjects and assets, includes both in plan and apply payloads, and skips apply on preview', async () => {
  const root = createFakeRoot();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method || 'GET', body });
    const ctxRes = mockContextResponse(url);
    if (ctxRes) return ctxRes;
    if (url === '/api/subject/intent/plan') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          previewOnly: true,
          planId: 'int_ctx_1',
          plan: { planId: 'int_ctx_1', intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' } },
          intent: { subjectId: 'oc_wendy', usage: 'portrait', slot: 'dusk', action: 'compose' },
          steps: SAMPLE_STEPS,
        }),
      };
    }
    if (url === '/api/subject/intent/apply') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          replayed: false,
          receipt: { commandId: body.commandId, steps: SAMPLE_STEPS },
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const door = createIntentFrontDoor(root, { fetchImpl, makeCommandId: () => 'ui_ctx_01' });
  const planned = await door.plan('把温迪黄昏的立绘组合成木偶');
  assert.equal(planned.ok, true);
  assert.equal(calls.some((c) => c.url === '/api/subjects' && c.method === 'GET'), true);
  assert.equal(calls.some((c) => c.url === '/api/assets/audit' && c.method === 'GET'), true);
  assert.equal(calls.some((c) => c.url.includes('/intent/apply')), false);
  const planCall = calls.find((c) => c.url === '/api/subject/intent/plan');
  assert.ok(planCall);
  assert.deepEqual(planCall.body.subjects, SAMPLE_SUBJECTS);
  assert.deepEqual(planCall.body.assets, SAMPLE_ASSETS);

  const applied = await door.apply();
  assert.equal(applied.ok, true);
  const applyCall = calls.find((c) => c.url === '/api/subject/intent/apply');
  assert.ok(applyCall);
  assert.deepEqual(applyCall.body.subjects, SAMPLE_SUBJECTS);
  assert.deepEqual(applyCall.body.assets, SAMPLE_ASSETS);
});

test('missing assets shows Chinese hint, keeps error state and input, and never calls apply or plan', async () => {
  const root = createFakeRoot();
  const userText = '把温迪黄昏的立绘组合成木偶';
  root._input.value = userText;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === '/api/subjects') {
      return { ok: true, status: 200, json: async () => ({ ok: true, subjects: SAMPLE_SUBJECTS }) };
    }
    if (url === '/api/assets/audit') {
      return { ok: true, status: 200, json: async () => ({ ok: true, index: [], referenced: [] }) };
    }
    throw new Error(`should not call ${url}`);
  };

  const door = createIntentFrontDoor(root, { fetchImpl });
  const res = await door.plan();
  assert.equal(res.ok, false);
  assert.equal(root.getAttribute('data-intent-state'), 'error');
  assert.equal(root._input.value, userText);
  assert.equal(door.getState().text, userText);
  assert.match(res.message, /还没有可用素材/);
  assert.match(root._out.innerHTML, /还没有可用素材/);
  assert.equal(calls.some((u) => u.includes('/intent/apply')), false);
  assert.equal(calls.some((u) => u.includes('/intent/plan')), false);
});
