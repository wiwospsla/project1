import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const STATIC_DIR = resolve(ROOT, 'src/ui/static');
const LINE_SPLIT = new RegExp('\\r?\\n');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

const RIGBY2D_JS_FILES = [
  'animation.js', 'atlas.js', 'clipping.js', 'constraintdata.js', 'constraints.js',
  'curve.js', 'draw.js', 'filmfx.js', 'interop.js', 'machinedata.js',
  'machinerefs.js', 'math.js', 'model.js', 'pose.js', 'poses.js', 'scene.js', 'sequence.js',
];

const RIGBY2D_LICENSE_FILES = ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE'];

test('type isolation: director.html and director.js no longer mount #puppet-stage', () => {
  const dirHtml = read('src/ui/static/director.html');
  assert.equal(dirHtml.includes('id="puppet-stage"'), false, 'director.html must not contain id="puppet-stage"');
  assert.equal(dirHtml.includes('/puppet_stage.js'), false, 'director.html must not load /puppet_stage.js');
  assert.ok(dirHtml.includes('href="/director/puppet"'), 'director.html should link to /director/puppet');

  const dirJs = read('src/ui/static/director.js');
  assert.equal(dirJs.includes('puppet_stage.js'), false, 'director.js must not reference puppet_stage.js');
  assert.equal(dirJs.includes('puppet-stage'), false, 'director.js must not reference puppet-stage');
});

test('standalone puppet page uses single type and dark DTCG token fallbacks', () => {
  const html = read('src/ui/static/puppet.html');
  assert.ok(html.includes('id="puppet-stage"'), 'puppet.html must contain #puppet-stage');
  assert.ok(html.includes('src="/puppet.js"'), 'puppet.html must load /puppet.js');
  assert.ok(html.includes('src="/style_tokens_client.js"'), 'puppet.html must load /style_tokens_client.js');
  assert.ok(html.includes('href="/puppet.css"'), 'puppet.html must link /puppet.css');
  assert.equal(html.includes('id="oc-lab-root"'), false, 'puppet.html must not contain OC lab root');
  assert.equal(html.includes('id="tl-lanes"'), false, 'puppet.html must not contain director timeline lanes');
  assert.equal(html.includes('id="world-rules"'), false, 'puppet.html must not contain world rules panel');

  const css = read('src/ui/static/puppet.css');
  assert.ok(css.includes(':root'), 'puppet.css must declare :root token fallbacks');
  assert.ok(css.includes('--p1-color-bg:'), 'puppet.css must define --p1-color-bg');
  assert.ok(css.includes('--p1-color-ink:'), 'puppet.css must define --p1-color-ink');
  assert.ok(css.includes('color-scheme: dark'), 'puppet.css must opt into dark color-scheme');
  assert.equal(/#faf7ef|#fffdf8|#fbfaf6|#fff9ed/i.test(css), false, 'puppet.css must not use warm white background');
});

test('static whitelist exposes /director/puppet and /core/vendor/rigby2d/* without legacy prefix', () => {
  const required = [
    '/director/puppet',
    '/puppet.js',
    '/puppet.css',
    '/core/renderer_delegate.mjs',
    '/core/puppet_rig.mjs',
  ];
  for (const route of required) {
    assert.ok(STATIC_ASSETS.has(route), `missing route: ${route}`);
    const [relFile, mime] = STATIC_ASSETS.get(route);
    assert.ok(typeof mime === 'string' && mime.length > 0, `missing mime for ${route}`);
    assert.ok(existsSync(resolve(STATIC_DIR, relFile)), `target missing on disk for ${route}: ${relFile}`);
  }

  for (const file of RIGBY2D_JS_FILES) {
    const route = `/core/vendor/rigby2d/${file}`;
    assert.ok(STATIC_ASSETS.has(route), `missing rigby2d route: ${route}`);
    const [relFile, mime] = STATIC_ASSETS.get(route);
    assert.equal(mime, 'application/javascript', `unexpected mime for ${route}`);
    assert.ok(existsSync(resolve(STATIC_DIR, relFile)), `missing rigby2d file: ${relFile}`);
  }

  for (const file of RIGBY2D_LICENSE_FILES) {
    const route = `/core/vendor/rigby2d/${file}`;
    assert.ok(STATIC_ASSETS.has(route), `missing rigby2d license route: ${route}`);
    const [relFile, mime] = STATIC_ASSETS.get(route);
    assert.equal(mime, 'text/plain', `unexpected mime for ${route}`);
    assert.ok(existsSync(resolve(STATIC_DIR, relFile)), `missing rigby2d license file: ${relFile}`);
  }

  for (const key of STATIC_ASSETS.keys()) {
    assert.equal(key.startsWith('/vendor/rigby2d/'), false, `legacy route must be removed: ${key}`);
  }
});

test('puppet_stage.js delegates all geometry to RendererDelegate without legacy deformation math', () => {
  const src = read('src/ui/static/puppet_stage.js');
  assert.ok(src.includes('/core/renderer_delegate.mjs'), 'puppet_stage.js must import renderer_delegate.mjs');
  assert.ok(src.includes('renderScene('), 'puppet_stage.js must call renderScene(...)');
  for (const forbidden of ['pointToSegmentDist', 'computeDeformedLocal', 'rig.layers', 'rig.bones']) {
    assert.equal(src.includes(forbidden), false, `puppet_stage.js must not contain ${forbidden}`);
  }
});

test('line length guard (<= 140 cols) and server line count (<= 1250 lines)', () => {
  // director.js 本批只删行，其历史超长行不在本批范围
  const targets = [
    'src/ui/static/puppet_stage.js',
    'src/ui/static/puppet.html',
    'src/ui/static/puppet.js',
    'src/ui/static/puppet.css',
    'src/ui/static/director.html',
    'src/ui/static_whitelist.mjs',
    'test/p1-puppet-stage-route.test.mjs',
  ];
  for (const rel of targets) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
  const serverLines = read('src/ui/mondstadt_rpg_server.mjs').split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1250, `mondstadt_rpg_server.mjs has ${serverLines} lines, limit 1250`);
});
