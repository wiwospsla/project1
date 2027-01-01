import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

const REQUIRED_ROUTES = [
  '/',
  '/rp',
  '/workbench',
  '/director',
  '/studio_shell.js',
  '/context_inspector.js',
  '/style_tokens_client.js',
  '/puppet_stage.js',
  '/intent_front_door.js',
  '/vendor/xstate/xstate.esm.js',
];

test('STATIC_ASSETS exposes required routes with valid [file, mime] tuples', () => {
  assert.ok(STATIC_ASSETS instanceof Map, 'STATIC_ASSETS must be a Map');
  for (const route of REQUIRED_ROUTES) {
    assert.ok(STATIC_ASSETS.has(route), `missing required static route: ${route}`);
    const entry = STATIC_ASSETS.get(route);
    assert.ok(Array.isArray(entry) && entry.length === 2, `invalid entry for ${route}`);
    assert.ok(typeof entry[0] === 'string' && entry[0].length > 0, `empty file for ${route}`);
    assert.ok(typeof entry[1] === 'string' && entry[1].length > 0, `empty mime for ${route}`);
  }
});

test('mondstadt_rpg_server.mjs imports STATIC_ASSETS and stays <= 1180 lines', () => {
  const serverSrc = read('src/ui/mondstadt_rpg_server.mjs');
  assert.equal(
    serverSrc.includes('const assets = new Map(['),
    false,
    'mondstadt_rpg_server.mjs must not define inline assets Map',
  );
  assert.ok(
    serverSrc.includes("from './static_whitelist.mjs'"),
    'mondstadt_rpg_server.mjs must import from ./static_whitelist.mjs',
  );
  const lineCount = serverSrc.split(LINE_SPLIT).length;
  assert.ok(lineCount <= 1250, `mondstadt_rpg_server.mjs exceeds 1250 lines: ${lineCount}`);
  assert.ok(lineCount <= 1180, `mondstadt_rpg_server.mjs exceeds 1180 lines: ${lineCount}`);
});

test('static_whitelist.mjs and r11_static_whitelist.test.mjs keep lines <= 140 cols', () => {
  for (const rel of ['src/ui/static_whitelist.mjs', 'test/r11_static_whitelist.test.mjs']) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
