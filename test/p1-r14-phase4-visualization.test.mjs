import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORY_FACTOR_KINDS as CORE_FACTOR_KINDS, compileStoryFactors } from '../src/core/story_grammar.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  STORY_FACTOR_KINDS as UI_FACTOR_KINDS,
  buildStoryModeMachineConfig,
  closeFactorInspector,
  createStoryMapVizState,
  extractMachineGraph,
  getActiveFactor,
  normalizeFactorResponse,
  selectFactorNode,
} from '../src/ui/static/story_map_viz.js';

const xstateMod = await import('../src/ui/static/vendor/xstate/xstate.esm.js');

const readText = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('static_whitelist registers story_map_viz.js and story_map_viz.css', () => {
  assert.deepEqual(STATIC_ASSETS.get('/story_map_viz.js'), ['story_map_viz.js', 'application/javascript']);
  assert.deepEqual(STATIC_ASSETS.get('/story_map_viz.css'), ['story_map_viz.css', 'text/css']);
});

test('UI factor kinds stay locked to core STORY_FACTOR_KINDS (all 6 kinds)', () => {
  assert.equal(CORE_FACTOR_KINDS.length, 6);
  assert.deepEqual([...UI_FACTOR_KINDS], [...CORE_FACTOR_KINDS]);
  const compiled = compileStoryFactors({ pacing: 'fast', dialogueDensity: 'high', detailFocus: 'sensory' }, null, { seed: 42 });
  const norm = normalizeFactorResponse({ ...compiled, provider: 'story-grammar', version: '1.2.8' });
  assert.equal(norm.ok, true);
  assert.equal(norm.factors.length, 6);
  assert.deepEqual(norm.missingKinds, []);
  assert.deepEqual(norm.factors.map((f) => f.kind), [...CORE_FACTOR_KINDS]);
});

test('xstate 5.33.5 builds Mode state machine from unified_studio_state.modes and syuzhet fallback', () => {
  const customModes = {
    rootId: 'act_festival',
    modes: {
      act_festival: { id: 'act_festival', label: '风花主线', enabled: true, layers: [{ layer: 'stage' }], children: ['act_secret'] },
      act_secret: { id: 'act_secret', label: '暗线追踪', enabled: true, layers: [], children: [] },
    },
  };
  const cfg1 = buildStoryModeMachineConfig(customModes, {});
  assert.equal(cfg1.source, 'unified_studio_state.modes');
  assert.equal(cfg1.initial, 'act_festival');
  const g1 = extractMachineGraph(xstateMod, cfg1);
  assert.equal(g1.engine, 'xstate@5.33.5');
  assert.equal(g1.current, 'act_festival');
  assert.equal(g1.states.length, 2);
  assert.ok(g1.edges.some((e) => e.from === 'act_festival' && e.to === 'act_secret'));

  const cfg2 = buildStoryModeMachineConfig({ modes: {} }, { syuzhetMode: 'mystery' });
  assert.equal(cfg2.source, 'story_process_state.syuzhetMode');
  assert.equal(cfg2.initial, 'mystery');
  const g2 = extractMachineGraph(xstateMod, cfg2);
  assert.equal(g2.engine, 'xstate@5.33.5');
  assert.equal(g2.current, 'mystery');
  assert.equal(g2.states.length, 4);
  const nextEdge = g2.edges.find((e) => e.from === 'mystery' && e.to === 'rashomon');
  assert.ok(nextEdge);
  const snap0 = xstateMod.getInitialSnapshot(g2.machine);
  const nextSnap = xstateMod.getNextSnapshot(g2.machine, snap0, { type: nextEdge.eventType });
  assert.equal(nextSnap.value, 'rashomon');
});

test('studio_shell strips legacy 3-column chrome on /world and /story-map and uses dark palette', () => {
  const shellJs = readText('src/ui/static/studio_shell.js');
  const vizCss = readText('src/ui/static/story_map_viz.css');
  const vendorJs = readText('src/ui/static/story_graph_vendor.js');
  const serverLines = readText('src/ui/mondstadt_rpg_server.mjs').split(/\r?\n/).length;

  assert.ok(serverLines <= 1180, `server line count ${serverLines} exceeds 1180`);
  assert.match(shellJs, /isStrippedStandalone/);
  assert.match(shellJs, /is-stripped-shell/);
  assert.match(shellJs, /renderStoryFactorsPanel/);
  assert.match(shellJs, /renderModeMachinePanel/);
  assert.match(vizCss, /\.ss-app\.is-stripped-shell/);
  assert.doesNotMatch(vendorJs, /#f9f5eb|#f4efe6|#f6eaeb|#e8f3f8|#fbf8f1/i);
});

test('WCAG luminance contrast >= 4.5:1 for all dark standalone UI token pairs', () => {
  const hexToRgb = (hex) => {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  };
  const lum = (hex) => {
    const [r, g, b] = hexToRgb(hex).map((c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const pairs = [
    ['#e8edf2', '#14171c'],
    ['#e8edf2', '#1d222a'],
    ['#e8edf2', '#262d38'],
    ['#b8c4d0', '#1d222a'],
    ['#b8c4d0', '#14171c'],
    ['#9fd6c2', '#1a2b25'],
    ['#9fd6c2', '#262d38'],
    ['#f0cf8e', '#262d38'],
    ['#f0cf8e', '#2e2618'],
    ['#f4b4a8', '#311d1a'],
    ['#090d14', '#6c9bd2'],
  ];
  for (const [fg, bg] of pairs) {
    const r = ratio(fg, bg);
    assert.ok(r >= 4.5, `Contrast ${fg} on ${bg} is ${r.toFixed(2)}:1 < 4.5:1`);
  }
});

test('closing factor inspector preserves selection & inspectedId and allows reopening same node', () => {
  const compiled = compileStoryFactors({ pacing: 'normal', dialogueDensity: 'medium', detailFocus: 'balanced' }, null, { seed: 7 });
  const norm = normalizeFactorResponse({ ...compiled, provider: 'story-grammar', version: '1.2.8' });
  const state = createStoryMapVizState();
  state.factorsData = norm;

  assert.equal(state.inspectorOpen, false);
  const conflict = norm.factors.find((f) => f.kind === 'conflict');
  const motif = norm.factors.find((f) => f.kind === 'motif');
  assert.ok(conflict && motif);

  // Select conflict -> opens inspector with conflict kind/id
  const picked1 = selectFactorNode(state, 'conflict');
  assert.equal(picked1?.id, conflict.id);
  assert.equal(state.inspectorOpen, true);
  assert.equal(state.selectedFactorKind, 'conflict');
  assert.equal(state.selectedFactorId, conflict.id);
  assert.equal(getActiveFactor(state)?.id, conflict.id);

  // Close inspector -> inspectorOpen becomes false, selection & inspectedId stay intact
  const closed = closeFactorInspector(state);
  assert.equal(closed.inspectorOpen, false);
  assert.equal(closed.selectedFactorKind, 'conflict');
  assert.equal(closed.selectedFactorId, conflict.id);
  assert.equal(state.inspectorOpen, false);
  assert.equal(state.selectedFactorKind, 'conflict');
  assert.equal(state.selectedFactorId, conflict.id);
  assert.equal(getActiveFactor(state)?.id, conflict.id);

  // Re-click same node -> inspector reopens with exact same id
  const reopened = selectFactorNode(state, 'conflict');
  assert.equal(state.inspectorOpen, true);
  assert.equal(reopened?.kind, 'conflict');
  assert.equal(reopened?.id, conflict.id);
  assert.equal(state.selectedFactorId, conflict.id);

  // Switch to another node -> selection and inspector update synchronously
  const switched = selectFactorNode(state, motif);
  assert.equal(state.inspectorOpen, true);
  assert.equal(switched?.kind, 'motif');
  assert.equal(state.selectedFactorKind, 'motif');
  assert.equal(state.selectedFactorId, motif.id);
});

test('all modified/created JS/CSS/MJS files stay within 140 columns per line', () => {
  const files = [
    'src/ui/static/story_map_viz.js',
    'src/ui/static/story_map_viz.css',
    'src/ui/static_whitelist.mjs',
    'scripts/p1-r14-phase4-visualization.mjs',
    'scripts/p1-r14-phase4-shots.mjs',
    'test/p1-r14-phase4-visualization.test.mjs',
  ];
  for (const rel of files) {
    const lines = readText(rel).split(/\r?\n/);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} length ${line.length} > 140`);
    });
  }
});

test('live temp server serves /story-map, /world, story_map_viz assets, and 6 grammar factors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r14-p4-test-'));
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath: join(dir, 'test.sqlite'), safeMode: true });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    for (const path of ['/story-map', '/world', '/story_map_viz.js', '/story_map_viz.css']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, `${path} status ${res.status}`);
    }
    const gr = await (await fetch(`${base}/api/story/grammar-preview?count=3`)).json();
    assert.equal(gr.ok, true);
    assert.equal(gr.factors.length, 6);
    assert.deepEqual(gr.factors.map((f) => f.kind), [...CORE_FACTOR_KINDS]);
    const mr = await (await fetch(`${base}/api/subject/modes`)).json();
    assert.equal(mr.ok, true);
    assert.equal(typeof mr.modes, 'object');
  } finally {
    await srv.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
