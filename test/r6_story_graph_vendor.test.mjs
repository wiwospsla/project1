import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CY_ROUTE = '/vendor/cytoscape/cytoscape.min.js';
const DAGRE_ROUTE = '/vendor/dagre/dagre.min.js';
const LINE_SPLIT = new RegExp('\\r?\\n');

const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

function loadVendorModuleAsVmScript(source, context) {
  const transformed = source
    .replace(/^\s*export\s+const\s+/gm, 'const ')
    .replace(/^\s*export\s+function\s+/gm, 'function ')
    + '\n;({ getStoryGraphVendors, computeDagreStoryLayout, initStoryGraphCytoscape, createStoryGraphController });';
  return vm.runInNewContext(transformed, context, { filename: 'story_graph_vendor.vm.js' });
}

test('vendored cytoscape and dagre bundles exist and are non-empty', () => {
  const cyStat = statSync(resolve(ROOT, 'src/ui/static/vendor/cytoscape/cytoscape.min.js'));
  const dagreStat = statSync(resolve(ROOT, 'src/ui/static/vendor/dagre/dagre.min.js'));
  assert.ok(cyStat.isFile() && cyStat.size > 0);
  assert.ok(dagreStat.isFile() && dagreStat.size > 0);
});

test('mondstadt_rpg.html loads cytoscape and dagre defer scripts before module scripts', () => {
  const html = read('src/ui/static/mondstadt_rpg.html');
  const cyTag = `<script src="${CY_ROUTE}" defer></script>`;
  const dagreTag = `<script src="${DAGRE_ROUTE}" defer></script>`;
  const cyIdx = html.indexOf(cyTag);
  const dagreIdx = html.indexOf(dagreTag);
  const moduleIdx = html.indexOf('<script type="module"');

  assert.ok(cyIdx >= 0, 'mondstadt_rpg.html must load cytoscape with defer');
  assert.ok(dagreIdx >= 0, 'mondstadt_rpg.html must load dagre with defer');
  assert.ok(moduleIdx > cyIdx, 'cytoscape script must appear before module scripts');
  assert.ok(moduleIdx > dagreIdx, 'dagre script must appear before module scripts');
});

test('story_graph_vendor.js invokes window.cytoscape and window.dagre with fallback branches', () => {
  const src = read('src/ui/static/story_graph_vendor.js');
  assert.match(src, /window\.cytoscape/);
  assert.match(src, /window\.dagre/);
  assert.match(src, /dagre\.graphlib\.Graph/);
  assert.match(src, /dagre\.layout\(g\)/);
  assert.match(src, /cytoscape\(/);
  assert.match(src, /if \(!vendors\) return null/);
  assert.match(src, /if \(!vendors \|\| !container\) return null/);
  src.split(LINE_SPLIT).forEach((line, idx) => {
    assert.ok(line.replace(/\r$/, '').length <= 140, `story_graph_vendor.js:${idx + 1} exceeds 140 cols`);
  });
});

test('studio_shell.js wires story_graph_vendor while preserving legacy layout body', () => {
  const src = read('src/ui/static/studio_shell.js');
  const vendorPath = './story_graph_vendor' + '.js';
  const vendorImportRe = new RegExp('fr' + 'om' + " '" + vendorPath.replaceAll('.', '\\.') + "'");
  assert.match(src, vendorImportRe);
  assert.match(src, /function stComputeGraphLayout\(facts = \[\], links = \[\]\)/);
  assert.match(src, /computeDagreStoryLayout\(facts, links,/);
  assert.match(src, /const tickGroups = new Map\(\);/);
  assert.match(src, /ST_PAD_X \+ col \* ST_COL_GAP/);
  assert.match(src, /initStoryGraphCytoscape\(cyHost,/);
  assert.match(src, /stSvgEl\('svg',/);
  for (const forbidden of ['rm-right-inspector', 'oc-lab-root', 'story-process-panel']) {
    assert.ok(!src.includes(forbidden), `studio_shell.js must not contain ${forbidden}`);
  }
});

test('story_graph_vendor.js fallback path in node:vm returns null without throwing', () => {
  const src = read('src/ui/static/story_graph_vendor.js');
  const mod = loadVendorModuleAsVmScript(src, { window: {}, console });
  const facts = [
    { id: 'f1', tick: 1, fact: 'start', visibility: 'public' },
    { id: 'f2', tick: 2, fact: 'end', visibility: 'public' },
  ];
  const links = [{ id: 'l1', from: 'f1', to: 'f2', kind: 'causes', visibility: 'public' }];

  assert.equal(mod.getStoryGraphVendors(), null);
  assert.equal(mod.computeDagreStoryLayout(facts, links), null);
  assert.equal(mod.initStoryGraphCytoscape({}, { facts, links }), null);
  assert.equal(mod.createStoryGraphController(facts, links), null);
});

test('story_graph_vendor.js computes causal dagre layout in node:vm using real vendored dagre', () => {
  const dagreCode = read('src/ui/static/vendor/dagre/dagre.min.js');
  const vendorSrc = read('src/ui/static/story_graph_vendor.js');
  const ctx = { structuredClone, console, setTimeout, clearTimeout };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(dagreCode, ctx, { filename: 'dagre.min.js' });
  ctx.window.cytoscape = function fakeCytoscape() {
    return null;
  };
  const mod = loadVendorModuleAsVmScript(vendorSrc, ctx);
  const facts = [
    { id: 'effect', tick: 1, fact: 'effect node', visibility: 'public' },
    { id: 'cause', tick: 5, fact: 'cause node', visibility: 'public' },
  ];
  const links = [{ id: 'l1', from: 'cause', to: 'effect', kind: 'causes', visibility: 'public' }];
  const layout = mod.computeDagreStoryLayout(facts, links);

  assert.ok(layout, 'dagre layout should succeed when both globals exist');
  assert.equal(layout.engine, 'dagre');
  assert.ok(
    layout.pos.get('cause').cx < layout.pos.get('effect').cx,
    'causal layout must place cause left of effect regardless of tick order',
  );
});
