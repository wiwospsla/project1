import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ANIME_ROUTE = '/vendor/animejs/anime.umd.min.js';
const VTT_ROUTE = '/vendor/vttjs/vtt.min.js';
const ANIME_FILE = resolve(ROOT, 'src/ui/static/vendor/animejs/anime.umd.min.js');
const VTT_FILE = resolve(ROOT, 'src/ui/static/vendor/vttjs/vtt.min.js');

test('vendored anime.js and vtt.js bundles exist and are non-empty', () => {
  const animeStat = statSync(ANIME_FILE);
  const vttStat = statSync(VTT_FILE);
  assert.ok(animeStat.isFile() && animeStat.size > 0, 'anime.umd.min.js should be non-empty');
  assert.ok(vttStat.isFile() && vttStat.size > 0, 'vtt.min.js should be non-empty');
});

test('director.html loads both vendor scripts with defer before module scripts', () => {
  const html = readFileSync(resolve(ROOT, 'src/ui/static/director.html'), 'utf8');
  const animeTag = `<script src="${ANIME_ROUTE}" defer></script>`;
  const vttTag = `<script src="${VTT_ROUTE}" defer></script>`;
  const animeIdx = html.indexOf(animeTag);
  const vttIdx = html.indexOf(vttTag);
  const moduleIdx = html.indexOf('<script type="module"');
  const directorIdx = html.indexOf('<script type="module" src="/director.js"></script>');

  assert.ok(animeIdx >= 0, 'director.html must load anime.umd.min.js with defer');
  assert.ok(vttIdx >= 0, 'director.html must load vtt.min.js with defer');
  assert.ok(moduleIdx > animeIdx, 'anime.js must appear before module scripts');
  assert.ok(moduleIdx > vttIdx, 'vtt.js must appear before module scripts');
  assert.ok(directorIdx > moduleIdx - 1, 'director.js module script must remain present');
});

test('vendor script routes match static route definitions in static_whitelist.mjs', () => {
  const serverSrc = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  assert.ok(
    serverSrc.includes("from './static_whitelist.mjs'"),
    'mondstadt_rpg_server.mjs must import static_whitelist.mjs',
  );
  assert.deepEqual(
    STATIC_ASSETS.get(ANIME_ROUTE),
    ['vendor/animejs/anime.umd.min.js', 'application/javascript'],
    'STATIC_ASSETS must serve anime.umd.min.js',
  );
  assert.deepEqual(
    STATIC_ASSETS.get(VTT_ROUTE),
    ['vendor/vttjs/vtt.min.js', 'application/javascript'],
    'STATIC_ASSETS must serve vtt.min.js',
  );
});

test('director.js wires window.anime and window.WebVTT with graceful fallback branches', () => {
  const js = readFileSync(resolve(ROOT, 'src/ui/static/director.js'), 'utf8');

  // anime.js real usage and fallback
  assert.match(js, /window\.anime/, 'director.js should reference window.anime');
  assert.match(js, /typeof lib\.animate !== 'function'/, 'director.js should guard lib.animate');
  assert.match(js, /lib\.animate\(target,\s*props\)/, 'director.js should invoke lib.animate');
  assert.match(js, /animateVendor\(card,/, 'highlight should animate selected card');
  assert.match(js, /animateVendor\(strip,/, 'highlight should animate selected timeline strip');
  assert.match(js, /animateVendor\(el\('subtitle'\),/, 'shot switch should animate subtitle');

  // vtt.js real usage and fallback
  assert.match(js, /window\.WebVTT/, 'director.js should reference window.WebVTT');
  assert.match(js, /typeof vtt\.Parser !== 'function'/, 'director.js should guard WebVTT.Parser');
  assert.match(js, /new vtt\.Parser\(window,\s*vtt\.StringDecoder\(\)\)/, 'director.js should instantiate WebVTT.Parser');
  assert.match(js, /parser\.parse\(source\)/, 'director.js should call parser.parse');
  assert.match(js, /parser\.flush\(\)/, 'director.js should call parser.flush');
  assert.match(js, /engine:\s*'fallback'/, 'director.js should define fallback subtitle result');
  assert.match(js, /parseSubtitleWithVtt\(subClip\.speaker,/, 'multi-track preview should use WebVTT helper');
  assert.match(js, /parseSubtitleWithVtt\(s\.speaker,/, 'shot preview should use WebVTT helper');
});
