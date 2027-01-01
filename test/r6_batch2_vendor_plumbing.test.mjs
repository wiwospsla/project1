import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOTICES_PATH = resolve(ROOT, 'src/ui/static/vendor/THIRD_PARTY_NOTICES.md');
const SERVER_PATH = resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs');
const FORBIDDEN_LICENSE_RE = /\b(GPL|AGPL|LGPL|EPL)\b/i;

const VENDORS = [
  {
    name: 'story-grammar',
    heading: '## 8. story-grammar',
    version: '1.2.8',
    repo: 'https://github.com/videlais/story-grammar',
    bundleRel: 'vendor/story-grammar/story-grammar.bundle.js',
    licenseRel: 'vendor/story-grammar/LICENSE',
    globalName: 'StoryGrammar',
    globalType: 'object',
  },
];

function getNoticeSection(notices, heading) {
  const start = notices.indexOf(heading);
  assert.ok(start >= 0, `THIRD_PARTY_NOTICES.md missing section: ${heading}`);
  const next = notices.indexOf('\n## ', start + heading.length);
  return next >= 0 ? notices.slice(start, next) : notices.slice(start);
}

test('R6-Batch2 vendor bundles and LICENSE files exist, match notices, and use allowed licenses', () => {
  const notices = readFileSync(NOTICES_PATH, 'utf8');
  for (const v of VENDORS) {
    const bundlePath = resolve(ROOT, 'src/ui/static', v.bundleRel);
    const licensePath = resolve(ROOT, 'src/ui/static', v.licenseRel);
    const bundleStat = statSync(bundlePath);
    const licenseStat = statSync(licensePath);

    assert.ok(bundleStat.isFile() && bundleStat.size > 0, `${v.bundleRel} must be non-empty`);
    assert.ok(licenseStat.isFile() && licenseStat.size > 0, `${v.licenseRel} must be non-empty`);

    const bundleBuf = readFileSync(bundlePath);
    const bundleSha = createHash('sha256').update(bundleBuf).digest('hex');
    const licenseBuf = readFileSync(licensePath);
    const licenseSha = createHash('sha256').update(licenseBuf).digest('hex');
    const licenseText = licenseBuf.toString('utf8');
    const section = getNoticeSection(notices, v.heading);

    assert.ok(section.includes(`- **Repository:** ${v.repo}`), `${v.name} section missing repo`);
    assert.ok(section.includes(`- **Version:** \`${v.version}\``), `${v.name} section missing version`);
    assert.ok(section.includes(`- **Size:** \`${bundleStat.size}\` bytes`), `${v.name} bundle bytes mismatch`);
    assert.ok(section.includes(`- **SHA-256:** \`${bundleSha}\``), `${v.name} bundle sha256 mismatch`);
    assert.ok(section.includes(`- **Size:** \`${licenseStat.size}\` bytes`), `${v.name} license bytes mismatch`);
    assert.ok(section.includes(`- **SHA-256:** \`${licenseSha}\``), `${v.name} license sha256 mismatch`);
    assert.ok(section.includes('- **License:** MIT License'), `${v.name} section must declare MIT License`);
    assert.equal(FORBIDDEN_LICENSE_RE.test(section), false, `${v.name} notice must not reference forbidden licenses`);
    assert.equal(FORBIDDEN_LICENSE_RE.test(licenseText), false, `${v.name} LICENSE must not be GPL/AGPL/LGPL/EPL`);
  }
});

test('server assets map wires R6-Batch2 vendor routes and stays within 1250 lines', () => {
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const lineCount = serverSrc.split(/\r?\n/).length;
  assert.ok(lineCount <= 1250, `mondstadt_rpg_server.mjs exceeded 1250 lines: ${lineCount}`);

  assert.ok(serverSrc.includes("from './static_whitelist.mjs'"), 'server must import static_whitelist.mjs');

  for (const v of VENDORS) {
    assert.deepEqual(
      STATIC_ASSETS.get(`/${v.bundleRel}`),
      [v.bundleRel, 'application/javascript'],
      `missing server route for ${v.bundleRel}`,
    );
    assert.deepEqual(
      STATIC_ASSETS.get(`/${v.licenseRel}`),
      [v.licenseRel, 'text/plain'],
      `missing server route for ${v.licenseRel}`,
    );
  }
});

test('rejected R6-Batch2 candidates are not vendored in THIRD_PARTY_NOTICES.md', () => {
  const notices = readFileSync(NOTICES_PATH, 'utf8');
  assert.equal(/\bnarrat\b/i.test(notices), false, 'narrat must not be listed in THIRD_PARTY_NOTICES.md');
  assert.equal(/character-forge/i.test(notices), false, 'character-forge must not be listed in THIRD_PARTY_NOTICES.md');
});

test('story-grammar UMD bundle executes cleanly in isolated node:vm context and parses rules', () => {
  const v = VENDORS[0];
  const bundlePath = resolve(ROOT, 'src/ui/static', v.bundleRel);
  const src = readFileSync(bundlePath, 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: v.bundleRel });

  assert.equal(typeof sandbox[v.globalName], v.globalType, 'StoryGrammar global must be attached');
  assert.equal(typeof sandbox.StoryGrammar.Parser, 'function', 'StoryGrammar.Parser must be a function');
  const parser = new sandbox.StoryGrammar.Parser();
  parser.addRule('hero', ['Amber']);
  parser.addRule('place', ['Mondstadt']);
  const result = parser.parse('%hero% visits %place%');
  assert.equal(result, 'Amber visits Mondstadt');
});
