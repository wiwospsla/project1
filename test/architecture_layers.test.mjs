import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LEGACY_DOM_PANELS } from '../src/ui/static/panel_registry.js';
import { CANONICAL_OWNERSHIP } from '../src/core/canonical_projection.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const LINE_SPLIT = new RegExp('\\r?\\n');
const html = read('src/ui/static/mondstadt_rpg.html');

const MAJOR_PANELS = [
  'oc-lab-root', 'story-process-panel', 'world-sim-plus-panel', 'rp-mainline-panel', 'constellation-section',
  'festival-stage', 'story-cards-strip', 'asset-upload-panel', 'actor-phil-panel', 'text-mapping-panel',
  'overlay-panel', 'emergence-panel', 'storylet-stag-panel', 'event-chunk-panel', 'rpgplus-panel',
  'viewer-panel', 'rm-right-inspector',
];

test('arch a: every LEGACY_DOM_PANELS domId exists in mondstadt_rpg.html', () => {
  assert.ok(LEGACY_DOM_PANELS.length > 0);
  for (const p of LEGACY_DOM_PANELS) {
    assert.ok(html.includes(`id="${p.domId}"`) || html.includes(`id='${p.domId}'`), `missing DOM id ${p.domId}`);
  }
});

test('arch b: studio_shell imports panel_registry and does not hard-hide legacy panels', () => {
  const src = read('src/ui/static/studio_shell.js');
  assert.match(src, /from\s+['"]\.\/panel_registry\.js['"]/);
  for (const id of ['rm-right-inspector', 'oc-lab-root', 'story-process-panel']) {
    assert.ok(!src.includes(id), `studio_shell.js hard-codes ${id}`);
  }
});

test('arch c: every major legacy HTML panel is registered in LEGACY_DOM_PANELS', () => {
  const registered = new Set(LEGACY_DOM_PANELS.map((p) => p.domId));
  for (const id of MAJOR_PANELS) {
    assert.ok(html.includes(`id="${id}"`) || html.includes(`id='${id}'`), `html lacks ${id}`);
    assert.ok(registered.has(id), `${id} not registered`);
  }
});

test('arch d: src/infrastructure does not import from src/ui', () => {
  const dir = join(ROOT, 'src/infrastructure');
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    assert.ok(!/(from\s+|import\s*\(\s*)['"][^'"]*\/ui\//.test(src), `${f} imports from ui`);
  }
});

test('arch e: canonical_projection declares single-writer ownership within 140 cols', () => {
  assert.ok(Array.isArray(CANONICAL_OWNERSHIP) && CANONICAL_OWNERSHIP.length > 0);
  const domains = new Set();
  for (const o of CANONICAL_OWNERSHIP) {
    assert.ok(o.domain && o.writer && o.module, 'ownership entry incomplete');
    assert.ok(!domains.has(o.domain), `duplicate domain ${o.domain}`);
    domains.add(o.domain);
  }
  const lines = read('src/core/canonical_projection.mjs').split(LINE_SPLIT);
  lines.forEach((l, i) => assert.ok(l.replace(/\r$/, '').length <= 140, `line ${i + 1} exceeds 140 cols`));
});

test('arch g: every relative JS import of static modules has a server static route', () => {
  const server = read('src/ui/mondstadt_rpg_server.mjs');
  assert.ok(server.includes("from './static_whitelist.mjs'"), 'server must import static_whitelist.mjs');
  const modules = [
    'studio_shell.js', 'studio_shell_panels.js', 'panel_registry.js', 'studio_store.js',
    'stage_compositor.js', 'stage_audio.js', 'asset_pool.js',
  ];
  const importRe = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+\.js)['"]/g;
  let checked = 0;
  for (const m of modules) {
    const src = read(`src/ui/static/${m}`);
    for (const match of src.matchAll(importRe)) {
      const route = '/' + match[1].replace(/^(\.\/|\.\.\/)+/, '');
      assert.ok(STATIC_ASSETS.has(route), `${m} imports ${match[1]} but STATIC_ASSETS lacks route ${route}`);
      checked += 1;
    }
  }
  assert.ok(checked > 0, 'no relative imports scanned');
});

test('arch h: route modules stay <= 140 cols, no raw newline split, no static imports', () => {
  const dir = join(ROOT, 'src/ui/routes');
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 4);
  const rawSplit = new RegExp('\\.split\\(\\s*([\'"`])\\\\n\\1\\s*\\)');
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    src.split(LINE_SPLIT).forEach((l, i) => assert.ok(l.length <= 140, `${f}:${i + 1} exceeds 140 cols`));
    assert.ok(!rawSplit.test(src), `${f} uses raw newline split`);
    assert.ok(!/(from\s+|import\s*\(\s*)['"][^'"]*\/ui\/static\//.test(src), `${f} imports from ui/static`);
    assert.ok(!/(from\s+|import\s*\(\s*)['"][^'"]*\/static\//.test(src), `${f} imports from static`);
  }
});

test('arch i: mondstadt_rpg_server.mjs stays <= 1250 lines (anti re-bloat ratchet)', () => {
  const n = read('src/ui/mondstadt_rpg_server.mjs').split(LINE_SPLIT).length;
  assert.ok(n <= 1250, `server has ${n} lines, limit 1250`);
});

test('arch f: new infrastructure modules respect 140 cols', () => {
  for (const f of ['src/infrastructure/llm_gateway.mjs', 'src/infrastructure/asset_storage.mjs']) {
    read(f).split(LINE_SPLIT).forEach((l, i) => assert.ok(l.replace(/\r$/, '').length <= 140, `${f}:${i + 1}`));
  }
});
