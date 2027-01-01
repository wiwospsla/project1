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

const VENDORS = [
  {
    name: 'cytoscape',
    heading: '## 3. cytoscape.js',
    version: '3.35.1',
    repo: 'https://github.com/cytoscape/cytoscape.js',
    bundleRel: 'vendor/cytoscape/cytoscape.min.js',
    licenseRel: 'vendor/cytoscape/LICENSE',
    globalName: 'cytoscape',
    globalType: 'function',
  },
  {
    name: 'dagre',
    heading: '## 4. @dagrejs/dagre',
    version: '3.1.5',
    repo: 'https://github.com/dagrejs/dagre',
    bundleRel: 'vendor/dagre/dagre.min.js',
    licenseRel: 'vendor/dagre/LICENSE',
    globalName: 'dagre',
    globalType: 'object',
  },
  {
    name: 'minisearch',
    heading: '## 5. minisearch',
    version: '7.3.0',
    repo: 'https://github.com/lucaong/minisearch',
    bundleRel: 'vendor/minisearch/minisearch.min.js',
    licenseRel: 'vendor/minisearch/LICENSE',
    globalName: 'MiniSearch',
    globalType: 'function',
  },
  {
    name: 'fflate',
    heading: '## 6. fflate',
    version: '0.8.4',
    repo: 'https://github.com/101arrowz/fflate',
    bundleRel: 'vendor/fflate/fflate.min.js',
    licenseRel: 'vendor/fflate/LICENSE',
    globalName: 'fflate',
    globalType: 'object',
  },
  {
    name: 'wavesurfer',
    heading: '## 7. wavesurfer.js',
    version: '8.1.7',
    repo: 'https://github.com/katspaugh/wavesurfer.js',
    bundleRel: 'vendor/wavesurfer/wavesurfer.min.js',
    licenseRel: 'vendor/wavesurfer/LICENSE',
    globalName: 'WaveSurfer',
    globalType: 'function',
  },
];

function getNoticeSection(notices, heading) {
  const start = notices.indexOf(heading);
  assert.ok(start >= 0, `THIRD_PARTY_NOTICES.md missing section: ${heading}`);
  const next = notices.indexOf('\n## ', start + heading.length);
  return next >= 0 ? notices.slice(start, next) : notices.slice(start);
}

test('all 5 R6 bundles and LICENSE files exist, are non-empty, and match notices', () => {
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
    const section = getNoticeSection(notices, v.heading);

    assert.ok(section.includes(`- **Repository:** ${v.repo}`), `${v.name} section missing repo`);
    assert.ok(section.includes(`- **Version:** \`${v.version}\``), `${v.name} section missing version`);
    assert.ok(section.includes(`- **Size:** \`${bundleStat.size}\` bytes`), `${v.name} bytes mismatch`);
    assert.ok(section.includes(`- **SHA-256:** \`${bundleSha}\``), `${v.name} sha256 mismatch`);
    assert.ok(section.includes('- **License:** '), `${v.name} section missing license field`);
  }
});

test('server assets map wires all 5 JS bundles and 5 LICENSE files', () => {
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const lineCount = serverSrc.split(/\r?\n/).length;
  assert.ok(lineCount <= 1250, `mondstadt_rpg_server.mjs exceeded 1250 lines: ${lineCount}`);

  assert.ok(serverSrc.includes("from './static_whitelist.mjs'"), 'server must import static_whitelist.mjs');

  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/animejs/anime.umd.min.js'),
    ['vendor/animejs/anime.umd.min.js', 'application/javascript'],
    'existing anime.js route must stay intact',
  );
  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/animejs/LICENSE.md'),
    ['vendor/animejs/LICENSE.md', 'text/plain'],
    'existing anime.js LICENSE route must stay intact',
  );
  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/vttjs/vtt.min.js'),
    ['vendor/vttjs/vtt.min.js', 'application/javascript'],
    'existing vtt.js route must stay intact',
  );
  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/vttjs/LICENSE'),
    ['vendor/vttjs/LICENSE', 'text/plain'],
    'existing vtt.js LICENSE route must stay intact',
  );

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

test('THIRD_PARTY_NOTICES.md does not contain elkjs', () => {
  const notices = readFileSync(NOTICES_PATH, 'utf8');
  assert.equal(/elkjs/i.test(notices), false, 'elkjs must not be listed in THIRD_PARTY_NOTICES.md');
});

test('all 5 UMD/IIFE bundles execute cleanly in isolated node:vm contexts and expose globals', () => {
  for (const v of VENDORS) {
    const bundlePath = resolve(ROOT, 'src/ui/static', v.bundleRel);
    const src = readFileSync(bundlePath, 'utf8');
    const sandbox = {};
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: v.bundleRel });
    assert.equal(
      typeof sandbox[v.globalName],
      v.globalType,
      `${v.name} should attach global ${v.globalName} of type ${v.globalType}`,
    );
  }
});
