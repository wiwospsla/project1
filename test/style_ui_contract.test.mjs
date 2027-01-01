import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PANEL_PATH = resolve(ROOT, 'src/ui/static/style_pack_panel.js');
const LINE_SPLIT = new RegExp('\\r?\\n');
const SOURCE = readFileSync(PANEL_PATH, 'utf8');

test('style_pack_panel.js defines four control factories (number, select, boolean, enum)', () => {
  assert.match(SOURCE, /function\s+renderNumberControl\s*\(/);
  assert.match(SOURCE, /function\s+renderSelectControl\s*\(/);
  assert.match(SOURCE, /function\s+renderBooleanControl\s*\(/);
  assert.match(SOURCE, /function\s+renderEnumControl\s*\(/);
  assert.match(SOURCE, /CONTROL_FACTORIES\s*=\s*Object\.freeze\(\{[\s\S]*?\}\)/);

  const mapMatch = SOURCE.match(/CONTROL_FACTORIES\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
  assert.ok(mapMatch, 'CONTROL_FACTORIES mapping must exist');
  const mapBody = mapMatch[1];
  for (const kind of ['number', 'select', 'boolean', 'enum']) {
    assert.match(mapBody, new RegExp(`\\b${kind}\\s*:`));
  }
  const entryMatches = mapBody.match(/\b[a-zA-Z0-9_]+\s*:/g) || [];
  assert.equal(entryMatches.length, 4);

  assert.match(SOURCE, /STYLE_PARAM_TYPES\s*=\s*Object\.freeze\(\['number',\s*'select',\s*'boolean',\s*'enum'\]\)/);
  assert.doesNotMatch(SOURCE, /\.type\s*=\s*['"]number['"]/);
  assert.doesNotMatch(SOURCE, /input\s+type\s*=\s*['"]number['"]/i);
});

test('style_pack_panel.js contains no free-text input or textarea anywhere in source', () => {
  assert.doesNotMatch(SOURCE, /input\s+type\s*=\s*["']text["']/i);
  assert.doesNotMatch(SOURCE, /\.type\s*=\s*["']text["']/i);
  assert.doesNotMatch(SOURCE, /type\s*=\s*["']text["']/i);
  assert.doesNotMatch(SOURCE, /textarea/i);
});

test('style_pack_panel.js includes renderable:false branch and empty adjustable params copy', () => {
  assert.match(SOURCE, /renderable\s*:\s*false/);
  assert.match(SOURCE, /if\s*\(\s*!renderable\s*\)/);
  assert.match(SOURCE, /无可调参数/);
  assert.match(SOURCE, /!activeMeta\.renderable/);
});

test('style_pack_panel.js includes routesReady degradation branch', () => {
  assert.match(SOURCE, /const\s+routesReady\s*=\s*capabilities\.routesReady\s*!==\s*false/);
  assert.match(SOURCE, /if\s*\(\s*!routesReady\s*\)/);
  assert.match(SOURCE, /风格服务尚未接通（仅显示定义）/);
  assert.match(SOURCE, /canApply\s*=\s*routesReady\s*&&/);
  assert.match(SOURCE, /canPreview\s*=\s*routesReady\s*&&/);
});

test('style_pack_panel.js performs no fetch or XHR calls (callback-injected only)', () => {
  assert.doesNotMatch(SOURCE, /\bfetch\s*\(/);
  assert.doesNotMatch(SOURCE, /\bXMLHttpRequest\b/);
  assert.doesNotMatch(SOURCE, /\bsendBeacon\b/);
  assert.doesNotMatch(SOURCE, /\bWebSocket\b/);
  assert.doesNotMatch(SOURCE, /\bEventSource\b/);
});

test('style_pack_panel.js exports renderStylePackPanel', () => {
  const exportMatches = SOURCE.match(/^\s*export\s+/gm) || [];
  assert.equal(exportMatches.length, 1);
  assert.match(SOURCE, /export\s+function\s+renderStylePackPanel\s*\(/);
});

test('style_pack_panel.js respects <= 140 column line length gate', () => {
  const lines = SOURCE.split(LINE_SPLIT);
  for (let i = 0; i < lines.length; i += 1) {
    assert.ok(lines[i].length <= 140, `line ${i + 1} exceeds 140 chars (${lines[i].length})`);
  }
});
