import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SERVER_REL = 'src/ui/mondstadt_rpg_server.mjs';
const SERVER_SRC = readFileSync(join(ROOT, SERVER_REL), 'utf8');
const LINE_SPLIT = new RegExp('\\r?\\n');

const EXPECTED_RP_DOMAINS = [
  'duel_state',
  'last_settlement',
  'festival_state',
  'daily_rhythm_state',
  'rp_mainline_state',
  'world_sim_plus_state',
  'oc_mind_graph_state',
  'story_process_state',
  'unified_studio_state',
  'emergence_state',
  'director_state',
  'director_trust',
  'gear_bus_state',
  'author_preferences_v1',
  'rp_projects_index',
];

function extractRpDomains(source) {
  const match = source.match(/const\s+rpDomains\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
  assert.ok(match, 'expected rpDomains = new Set([...]) declaration in server');
  const items = [];
  const itemRe = /'([^']+)'/g;
  let itemMatch;
  while ((itemMatch = itemRe.exec(match[1])) !== null) {
    items.push(itemMatch[1]);
  }
  return items;
}

test('w4-1: handleStyleRoute is imported and mounted on server', () => {
  const importRe = /import\s*\{\s*handleStyleRoute\s*\}\s*from\s*'\.\/routes\/style_routes\.mjs';/;
  assert.match(SERVER_SRC, importRe, 'missing handleStyleRoute import from ./routes/style_routes.mjs');

  const mountCall = 'await handleStyleRoute({ method, pathname, request, response, ctx: routeCtx })';
  assert.ok(SERVER_SRC.includes(mountCall), 'missing handleStyleRoute mount call with routeCtx');
  const styleGuardRe = new RegExp(
    'const\\s+styleHandled\\s*=\\s*await\\s+handleStyleRoute\\(\\{\\s*' +
    'method,\\s*pathname,\\s*request,\\s*response,\\s*ctx:\\s*routeCtx\\s*' +
    '\\}\\);\\s*if\\s*\\(styleHandled\\)\\s*return;'
  );
  assert.match(SERVER_SRC, styleGuardRe, 'missing styleHandled guard return after handleStyleRoute call');
});

test('w4-2: legacy /api/story/style and handlePreferences branches remain intact', () => {
  const storyStyleImport = "import { handleStyle, handlePreferences } from './routes/story_style.mjs';";
  assert.ok(SERVER_SRC.includes(storyStyleImport), 'missing handleStyle/handlePreferences import');

  const storyStyleBranch = "if (pathname === '/api/story/style') return await handleStyle({method,request,response,ctx:routeCtx});";
  assert.ok(SERVER_SRC.includes(storyStyleBranch), 'missing /api/story/style branch');

  const prefGuardRe = new RegExp(
    'const\\s+prefHandled\\s*=\\s*await\\s+handlePreferences\\(\\{\\s*' +
    'method,\\s*pathname,\\s*request,\\s*response,\\s*ctx:\\s*routeCtx\\s*' +
    '\\}\\);\\s*if\\s*\\(prefHandled\\)\\s*return;'
  );
  assert.match(SERVER_SRC, prefGuardRe, 'missing handlePreferences branch');

  const storyStyleIdx = SERVER_SRC.indexOf(storyStyleBranch);
  const styleRouteIdx = SERVER_SRC.indexOf('await handleStyleRoute(');
  const prefIdx = SERVER_SRC.indexOf('await handlePreferences(');
  assert.ok(storyStyleIdx >= 0 && styleRouteIdx > storyStyleIdx, 'handleStyleRoute must be mounted after /api/story/style');
  assert.ok(prefIdx > styleRouteIdx, 'handlePreferences branch must follow handleStyleRoute mount');
});

test('w4-3: rpDomains set members remain character-for-character identical', () => {
  const actual = extractRpDomains(SERVER_SRC);
  assert.equal(actual.length, 15, `expected 15 rpDomains entries, got ${actual.length}`);
  assert.deepEqual(actual, EXPECTED_RP_DOMAINS, 'rpDomains members changed unexpectedly');
  assert.ok(!actual.includes('style_selection_v1'), 'style_selection_v1 must not be added to rpDomains');
});

test('w4-4: mondstadt_rpg_server.mjs stays within 1250-line gate', () => {
  const lineCount = SERVER_SRC.split(LINE_SPLIT).length;
  assert.ok(lineCount <= 1250, `server has ${lineCount} lines, limit is 1250`);
});
