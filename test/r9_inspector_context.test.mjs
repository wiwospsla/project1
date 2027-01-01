import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INSPECTOR_SOURCES,
  INSPECTOR_ERROR_CODES,
  resolveInspector,
  buildInspectorViewModel,
} from '../src/core/inspector_context.mjs';
import { handleSubjects } from '../src/ui/routes/subject_routes.mjs';
import {
  INSPECTOR_CONTAINER_ID,
  openInspector,
  closeInspector,
  getInspectorState,
  renderInspectorInto,
  wireInspectorEntries,
} from '../src/ui/static/context_inspector.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const LINE_SPLIT = new RegExp('\\r?\\n');

function buildTwoSubjectState() {
  return {
    schema: 'p1.studio_state.v1',
    version: 1,
    studioRev: 3,
    actors: {
      actor_alpha: {
        id: 'actor_alpha',
        name: '阿尔法',
        archetype: 'ALPHA_ARCH_SECRET',
        defense: 'ALPHA_DEFENSE_TOKEN',
        dynamics: { stocks: { 'actor_alpha.arousal': { value: 33, label: '张力' } } },
        switches: { alpha_flag: true },
        memories: ['ALPHA_MEM_UNIQUE_901'],
        relations: { actor_beta: { trust: 77, note: 'ALPHA_REL_NOTE' } },
      },
      actor_beta: {
        id: 'actor_beta',
        name: '贝塔',
        archetype: 'BETA_ARCH_SECRET',
        defense: 'BETA_DEFENSE_TOKEN',
        dynamics: { stocks: { 'actor_beta.arousal': { value: 88, label: '张力' } } },
        switches: { beta_flag: false },
        memories: ['BETA_MEM_UNIQUE_902'],
        relations: { actor_alpha: { trust: 12, note: 'BETA_REL_NOTE' } },
      },
    },
    scenes: {
      sc_harbor: {
        id: 'sc_harbor',
        name: '旧港码头',
        visibility: 'public',
        occupants: ['actor_alpha'],
        traces: ['HARBOR_TRACE_1'],
        exits: [{ toSceneId: 'sc_tower' }],
      },
    },
    assetCoordinates: {
      asset_alpha_1: {
        assetId: 'asset_alpha_1',
        subject: { kind: 'actor', id: 'actor_alpha', name: '阿尔法' },
        layer: 'asset',
        usage: 'portrait',
        time: { slot: 'morning', from: 0, to: 10 },
        filename: 'alpha_portrait.png',
        url: '/assets/alpha_portrait.png',
        needsReview: false,
      },
      asset_beta_1: {
        assetId: 'asset_beta_1',
        subject: { kind: 'actor', id: 'actor_beta', name: '贝塔' },
        layer: 'asset',
        usage: 'portrait',
        time: { slot: 'night', from: 10, to: 20 },
        filename: 'beta_portrait.png',
        url: '/assets/beta_portrait.png',
        needsReview: false,
      },
    },
    modes: {
      m_root: {
        id: 'm_root',
        label: '根模式',
        enabled: true,
        children: [],
        layers: [
          {
            layer: 'timeline',
            subjectId: 'actor_alpha',
            ref: 'ALPHA_TL_CUE',
            usage: 'timeline',
            time: { slot: 'morning', from: 1, to: 5 },
          },
          { layer: 'stage', subjectId: 'actor_alpha', ref: 'ALPHA_STAGE_CUE', usage: 'stage', time: { slot: 'dusk', from: 5, to: 9 } },
          { layer: 'timeline', subjectId: 'actor_beta', ref: 'BETA_TL_CUE', usage: 'timeline', time: { slot: 'night', from: 2, to: 6 } },
          { layer: 'stage', subjectId: 'actor_beta', ref: 'BETA_STAGE_CUE', usage: 'stage', time: { slot: 'night', from: 6, to: 9 } },
          { layer: 'memory', subjectId: '', ref: 'SHARED_UNTAGGED_MEM', usage: 'memory', time: { from: null, to: null } },
        ],
      },
    },
  };
}

function makeFakeCtx(initialState) {
  const store = new Map();
  if (initialState !== undefined) store.set('unified_studio_state', initialState);
  let setCount = 0;
  return {
    store,
    getSetCount: () => setCount,
    keys: () => [...store.keys()].sort(),
    getKv: (k) => store.get(k),
    setKv: (k, v) => {
      setCount += 1;
      store.set(k, v);
    },
    sendJson: (res, status, payload) => {
      res.statusCode = status;
      res.payload = payload;
      return payload;
    },
  };
}

function makeFakeRoot() {
  const attrs = {};
  return {
    attributes: attrs,
    hidden: true,
    innerHTML: '',
    textContent: '',
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    getAttribute(name) {
      return attrs[name];
    },
  };
}

test('hard acceptance 1: single inspector component serves all 4 entry sources', () => {
  const compSrc = read('src/ui/static/context_inspector.js');
  assert.equal(INSPECTOR_CONTAINER_ID, 'ctx-inspector');
  assert.equal((compSrc.match(/export const INSPECTOR_CONTAINER_ID\s*=/g) || []).length, 1);
  assert.equal((compSrc.match(/export function renderInspectorInto\(/g) || []).length, 1);

  const listeners = new Map();
  const fakeTarget = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const calls = [];
  const detach = wireInspectorEntries(fakeTarget, { openImpl: (ctx) => calls.push(ctx) });
  const clickHandler = listeners.get('click');
  assert.equal(typeof clickHandler, 'function');

  for (const src of INSPECTOR_SOURCES) {
    const entry = {
      dataset: {
        source: src,
        subjectId: 'actor_alpha',
        subjectKind: 'actor',
        focus: 'f1',
        playhead: '4.5',
        returnTo: '/director?workId=w1',
      },
      getAttribute: () => '',
    };
    clickHandler({ target: { closest: (sel) => (sel === '[data-inspector-entry]' ? entry : null) } });
  }
  detach();
  assert.deepEqual(calls.map((c) => c.source), ['starmap', 'subject', 'asset', 'track']);
  assert.ok(read('src/ui/static/mondstadt_rpg.html').includes('id="ctx-inspector"'));
  assert.ok(read('src/ui/static/director.html').includes('id="ctx-inspector"'));
  assert.ok(read('src/ui/static/studio_shell.js').includes("'data-source': 'starmap'"));
  assert.ok(read('src/ui/static/subject_panel.js').includes("setAttribute('data-source', 'subject')"));
  assert.ok(read('src/ui/static/mondstadt_rpg.html').includes('data-source="asset"'));
  assert.ok(read('src/ui/static/director.html').includes('data-source="track"'));
});

test('hard acceptance 2: closeInspector restores returnTo and preserves selection, playhead, focus', async () => {
  const state = buildTwoSubjectState();
  const root = makeFakeRoot();
  const payload = resolveInspector({
    state,
    subjectId: 'actor_alpha',
    source: 'track',
    returnTo: '/director?workId=demo&tab=multi',
    focus: 'clip_9',
    playhead: 12.5,
  });
  await openInspector(
    { subjectId: 'actor_alpha', source: 'track', returnTo: '/director?workId=demo&tab=multi', focus: 'clip_9', playhead: 12.5 },
    { root, fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }) },
  );
  const replaced = [];
  const closed = closeInspector({
    root,
    history: { replaceState: (data, title, url) => replaced.push({ data, title, url }) },
  });
  assert.equal(closed.open, false);
  assert.deepEqual(closed.selectedSubject, { kind: 'actor', id: 'actor_alpha' });
  assert.equal(closed.playhead, 12.5);
  assert.equal(closed.focus, 'clip_9');
  assert.equal(closed.returnTo, '/director?workId=demo&tab=multi');
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].url, '/director?workId=demo&tab=multi');
  const readBack = getInspectorState();
  assert.deepEqual(readBack.selectedSubject, { kind: 'actor', id: 'actor_alpha' });
  assert.equal(readBack.playhead, 12.5);
  assert.equal(readBack.focus, 'clip_9');
});

test('hard acceptance 3: missing subject returns empty sections and leaks zero other subject data', () => {
  const state = buildTwoSubjectState();
  const res = resolveInspector({
    state,
    subjectId: 'does_not_exist',
    source: 'subject',
    returnTo: '/?cat=actors',
    focus: 'search_box',
    playhead: 7,
  });
  assert.equal(res.ok, true);
  assert.equal(res.open, false);
  assert.equal(res.empty, true);
  assert.equal(res.reason, INSPECTOR_ERROR_CODES.SUBJECT_NOT_FOUND);
  assert.deepEqual(res.sections, []);
  assert.equal(res.subject, null);
  assert.equal(res.returnTo, '/?cat=actors');
  assert.equal(res.focus, 'search_box');
  assert.equal(res.playhead, 7);

  const json = JSON.stringify(res);
  assert.deepEqual(JSON.parse(json), res);
  for (const secret of [
    'actor_alpha', 'actor_beta', 'ALPHA_ARCH_SECRET', 'BETA_ARCH_SECRET',
    'ALPHA_MEM_UNIQUE_901', 'BETA_MEM_UNIQUE_902', 'ALPHA_TL_CUE', 'BETA_TL_CUE',
    'asset_alpha_1', 'asset_beta_1', 'sc_harbor',
  ]) {
    assert.ok(!json.includes(secret), `empty state leaked ${secret}`);
  }
  const vm = buildInspectorViewModel(res);
  assert.equal(vm.open, false);
  assert.equal(vm.empty, true);
  assert.deepEqual(vm.sections, []);
});

test('matched subject sections contain only that subjectId data and register missing sections', () => {
  const state = buildTwoSubjectState();
  const res = resolveInspector({ state, subjectId: 'actor_alpha', source: 'starmap' });
  assert.equal(res.ok, true);
  assert.equal(res.open, true);
  assert.equal(res.subject.id, 'actor_alpha');
  const json = JSON.stringify(res);
  assert.deepEqual(JSON.parse(json), res);
  assert.ok(json.includes('ALPHA_ARCH_SECRET'));
  assert.ok(json.includes('ALPHA_MEM_UNIQUE_901'));
  assert.ok(json.includes('ALPHA_TL_CUE'));
  assert.ok(json.includes('ALPHA_STAGE_CUE'));
  assert.ok(json.includes('asset_alpha_1'));
  for (const other of [
    'BETA_ARCH_SECRET', 'BETA_DEFENSE_TOKEN', 'BETA_MEM_UNIQUE_902',
    'BETA_TL_CUE', 'BETA_STAGE_CUE', 'asset_beta_1', 'SHARED_UNTAGGED_MEM',
  ]) {
    assert.ok(!json.includes(other), `actor_alpha payload leaked ${other}`);
  }
  const sceneRes = resolveInspector({ state, subjectId: 'sc_harbor', source: 'asset' });
  assert.equal(sceneRes.ok, true);
  assert.equal(sceneRes.subject.kind, 'scene');
  assert.ok(sceneRes.missing.includes('timeline'));
  assert.ok(sceneRes.missing.includes('stage'));
  assert.ok(sceneRes.missing.includes('assets'));
});

test('invalid source returns INVALID_SOURCE and route responds 400 without writing KV', async () => {
  const state = buildTwoSubjectState();
  const direct = resolveInspector({ state, subjectId: 'actor_alpha', source: 'popup' });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'INVALID_SOURCE');

  const ctx = makeFakeCtx(state);
  const beforeKeys = ctx.keys();
  const res = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/inspector',
    request: { url: '/api/subject/inspector?subjectId=actor_alpha&source=popup' },
    response: res,
    ctx,
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.code, 'INVALID_SOURCE');
  assert.equal(ctx.getSetCount(), 0);
  assert.deepEqual(ctx.keys(), beforeKeys);
});

test('route GET /api/subject/inspector reads persisted KV, returns open:true/false, zero writes', async () => {
  const state = buildTwoSubjectState();
  const ctx = makeFakeCtx(state);
  const beforeKeys = ctx.keys();

  const resHit = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/inspector',
    request: {
      url: '/api/subject/inspector?subjectId=actor_beta&source=subject&returnTo=%2F%3Fcat%3Dactors&focus=btn1&playhead=9.25',
    },
    response: resHit,
    ctx,
  });
  assert.equal(resHit.statusCode, 200);
  assert.equal(resHit.payload.ok, true);
  assert.equal(resHit.payload.open, true);
  assert.equal(resHit.payload.subject.id, 'actor_beta');
  assert.equal(resHit.payload.returnTo, '/?cat=actors');
  assert.equal(resHit.payload.focus, 'btn1');
  assert.equal(resHit.payload.playhead, 9.25);

  const resMiss = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/inspector',
    request: { url: '/api/subject/inspector?subjectId=ghost&source=subject' },
    response: resMiss,
    ctx,
  });
  assert.equal(resMiss.statusCode, 200);
  assert.equal(resMiss.payload.open, false);
  assert.equal(resMiss.payload.empty, true);
  assert.deepEqual(resMiss.payload.sections, []);

  assert.equal(ctx.getSetCount(), 0);
  assert.deepEqual(ctx.keys(), beforeKeys);
});

test('fetch failure and non-200 degrade cleanly to data-empty=1 without stale subject leak', async () => {
  const state = buildTwoSubjectState();
  const root = makeFakeRoot();
  const okPayload = resolveInspector({ state, subjectId: 'actor_alpha', source: 'subject' });
  await openInspector(
    { subjectId: 'actor_alpha', source: 'subject' },
    { root, fetchImpl: async () => ({ ok: true, status: 200, json: async () => okPayload }) },
  );
  assert.equal(root.getAttribute('data-empty'), '0');
  assert.equal(root.getAttribute('data-subject-id'), 'actor_alpha');

  await openInspector(
    { subjectId: 'actor_beta', source: 'subject' },
    { root, fetchImpl: async () => { throw new Error('offline'); } },
  );
  assert.equal(root.getAttribute('data-empty'), '1');
  assert.equal(root.getAttribute('data-subject-id'), '');
  assert.ok(!root.innerHTML.includes('actor_alpha'));
  assert.ok(!root.innerHTML.includes('ALPHA_ARCH_SECRET'));
  assert.ok(root.textContent.includes('检视器不可用'));

  await openInspector(
    { subjectId: 'actor_beta', source: 'asset' },
    { root, fetchImpl: async () => ({ ok: false, status: 503 }) },
  );
  assert.equal(root.getAttribute('data-empty'), '1');
  assert.equal(root.getAttribute('data-subject-id'), '');
  assert.ok(!root.innerHTML.includes('ALPHA_ARCH_SECRET'));

  renderInspectorInto(root, { ok: true, open: false, empty: true, source: 'track', sections: [] });
  assert.equal(root.getAttribute('data-empty'), '1');
  assert.equal(root.getAttribute('data-subject-id'), '');
});

test('all new/modified code files keep lines <= 140 cols and server whitelist has context_inspector.js', () => {
  const files = [
    'src/core/inspector_context.mjs',
    'src/ui/routes/subject_routes.mjs',
    'src/ui/static/context_inspector.js',
    'test/r9_inspector_context.test.mjs',
  ];
  for (const rel of files) {
    read(rel).split(LINE_SPLIT).forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
  const serverSrc = read('src/ui/mondstadt_rpg_server.mjs');
  const whitelistSrc = read('src/ui/static_whitelist.mjs');
  assert.ok(serverSrc.includes("from './static_whitelist.mjs'"));
  assert.ok(whitelistSrc.includes("['/context_inspector.js', ['context_inspector.js', 'application/javascript']]"));
  assert.ok(serverSrc.split(LINE_SPLIT).length <= 1250);
});

test('interactive controls inside entry skip openInspector while close button still works', async () => {
  const compSrc = read('src/ui/static/context_inspector.js');
  assert.ok(!compSrc.includes('preventDefault'), 'context_inspector.js must not call preventDefault');
  assert.ok(!compSrc.includes('stopPropagation'), 'context_inspector.js must not call stopPropagation');

  const controls = ['button', 'input', 'select', 'textarea', 'option', 'label', 'a', 'summary', 'details'];
  const listeners = new Map();
  const fakeTarget = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const root = makeFakeRoot();
  let fetchCalls = 0;
  let closeCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, open: true, subject: { id: 'actor_alpha', kind: 'actor', name: '阿尔法' }, sections: [] }),
    };
  };
  const detach = wireInspectorEntries(fakeTarget, {
    openImpl: (ctx) => openInspector(ctx, { root, fetchImpl: fakeFetch }),
    closeImpl: () => {
      closeCalls += 1;
    },
  });
  const clickHandler = listeners.get('click');
  assert.equal(typeof clickHandler, 'function');

  for (const tag of controls) {
    const entry = {
      dataset: { source: 'asset', subjectId: 'actor_alpha', subjectKind: 'actor' },
      getAttribute: () => '',
    };
    clickHandler({
      target: {
        closest: (sel) => {
          if (sel === '[data-inspector-close]') return null;
          if (sel === '[data-inspector-entry]') return entry;
          return sel.split(',').map((s) => s.trim()).includes(tag) ? { tagName: tag.toUpperCase() } : null;
        },
      },
    });
  }
  assert.equal(fetchCalls, 0, 'clicks on interactive controls must not trigger fetch/openInspector');

  clickHandler({
    target: {
      closest: (sel) => {
        if (sel === '[data-inspector-close]') return { tagName: 'BUTTON' };
        if (sel.split(',').map((s) => s.trim()).includes('button')) return { tagName: 'BUTTON' };
        return null;
      },
    },
  });
  assert.equal(closeCalls, 1, 'close button must still invoke closeInspector even though it is a button');
  assert.equal(fetchCalls, 0);

  const openedSources = [];
  const fetchUrls = [];
  const fakeFetchTrack = async (url) => {
    fetchUrls.push(String(url));
    fetchCalls += 1;
    const u = new URL(String(url), 'http://127.0.0.1');
    const source = u.searchParams.get('source') || '';
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        open: true,
        source,
        subject: { id: 'actor_alpha', kind: 'actor', name: '阿尔法' },
        sections: [],
      }),
    };
  };
  detach();
  const detachTrack = wireInspectorEntries(fakeTarget, {
    openImpl: (ctx) => openInspector(ctx, { root, fetchImpl: fakeFetchTrack }),
    closeImpl: () => {
      closeCalls += 1;
    },
  });
  const trackClickHandler = listeners.get('click');
  for (const src of ['starmap', 'subject', 'asset', 'track']) {
    const entry = {
      dataset: { source: src, subjectId: 'actor_alpha', subjectKind: 'actor' },
      getAttribute: () => '',
    };
    trackClickHandler({
      target: {
        closest: (sel) => (sel === '[data-inspector-entry]' ? entry : null),
      },
    });
    openedSources.push(src);
  }
  await new Promise((r) => setImmediate(r));
  detachTrack();
  assert.equal(fetchCalls, 4, 'all 4 non-control entry clicks must still open the inspector');
  assert.deepEqual(openedSources, ['starmap', 'subject', 'asset', 'track']);
  assert.deepEqual(
    fetchUrls.map((url) => new URL(url, 'http://127.0.0.1').searchParams.get('source')),
    ['starmap', 'subject', 'asset', 'track'],
  );
  assert.equal(root.getAttribute('data-subject-id'), 'actor_alpha');
  assert.equal(root.getAttribute('data-source'), 'track');
});

test('renderInspectorInto uses setAttribute exclusively when attributes is a throwing NamedNodeMap', () => {
  const recorded = {};
  const throwingNamedNodeMap = new Proxy({}, {
    set(_target, prop) {
      throw new TypeError(`Failed to set a named property '${String(prop)}' on 'NamedNodeMap': Named property setter isn't supported.`);
    },
  });
  const domRoot = {
    attributes: throwingNamedNodeMap,
    hidden: true,
    innerHTML: '',
    textContent: '',
    setAttribute(name, value) {
      recorded[name] = String(value);
    },
    getAttribute(name) {
      return recorded[name];
    },
  };
  const payload = {
    ok: true,
    open: true,
    source: 'starmap',
    subject: { id: 'actor_alpha', kind: 'actor', name: '阿尔法' },
    sections: [],
  };
  assert.doesNotThrow(() => renderInspectorInto(domRoot, payload));
  assert.equal(recorded['data-source'], 'starmap');
  assert.equal(recorded['data-subject-id'], 'actor_alpha');
  assert.equal(recorded['data-empty'], '0');
  assert.equal(domRoot.hidden, false);
});

test('renderInspectorInto falls back to attributes map when setAttribute is absent', () => {
  const attrs = {};
  const fakeRoot = {
    attributes: attrs,
    hidden: true,
    innerHTML: '',
    textContent: '',
  };
  const payload = {
    ok: true,
    open: true,
    source: 'asset',
    subject: { id: 'actor_beta', kind: 'actor', name: '贝塔' },
    sections: [],
  };
  assert.doesNotThrow(() => renderInspectorInto(fakeRoot, payload));
  assert.equal(attrs['data-source'], 'asset');
  assert.equal(attrs['data-subject-id'], 'actor_beta');
  assert.equal(attrs['data-empty'], '0');
  assert.equal(fakeRoot.hidden, false);
});

test('auto-wire attaches click listener even when container is absent', async () => {
  const calls = [];
  const fakeDoc = {
    readyState: 'complete',
    getElementById: () => null,
    addEventListener: (type, fn, opts) => {
      calls.push({ type, fn, opts });
    },
    removeEventListener: () => {},
  };
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  try {
    await import(`../src/ui/static/context_inspector.js?auto_no_container=${Date.now()}`);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  const clickCalls = calls.filter((c) => c.type === 'click');
  assert.equal(clickCalls.length, 1, 'should attach exactly one click listener without container');
});

test('auto-wire is idempotent when called repeatedly', async () => {
  const calls = [];
  const fakeDoc = {
    readyState: 'interactive',
    getElementById: () => null,
    addEventListener: (type, fn, opts) => {
      calls.push({ type, fn, opts });
    },
    removeEventListener: () => {},
  };
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  let mod;
  try {
    mod = await import(`../src/ui/static/context_inspector.js?auto_idempotent=${Date.now()}`);
    assert.equal(mod.autoWireInspector(fakeDoc), false);
    assert.equal(mod.autoWireInspector(fakeDoc), false);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  const clickCalls = calls.filter((c) => c.type === 'click');
  assert.equal(clickCalls.length, 1, 'repeated autoWireInspector calls must not add duplicate listeners');
});

test('auto-wire defers click listener until DOMContentLoaded when readyState is loading', async () => {
  const calls = [];
  const listeners = new Map();
  const fakeDoc = {
    readyState: 'loading',
    getElementById: () => null,
    addEventListener: (type, fn, opts) => {
      calls.push({ type, fn, opts });
      listeners.set(type, fn);
    },
    removeEventListener: () => {},
  };
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  try {
    const mod = await import(`../src/ui/static/context_inspector.js?auto_loading=${Date.now()}`);
    assert.equal(calls.filter((c) => c.type === 'click').length, 0, 'must not attach click immediately while loading');
    const dclCalls = calls.filter((c) => c.type === 'DOMContentLoaded');
    assert.equal(dclCalls.length, 1, 'must register DOMContentLoaded listener once');
    assert.equal(mod.autoWireInspector(fakeDoc), false);
    assert.equal(calls.filter((c) => c.type === 'DOMContentLoaded').length, 1, 'DOMContentLoaded registration must be idempotent');
    listeners.get('DOMContentLoaded')();
    assert.equal(calls.filter((c) => c.type === 'click').length, 1, 'DOMContentLoaded callback must attach click listener');
    listeners.get('DOMContentLoaded')();
    assert.equal(calls.filter((c) => c.type === 'click').length, 1, 'firing DOMContentLoaded twice must stay idempotent');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
