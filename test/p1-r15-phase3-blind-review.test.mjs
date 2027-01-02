// test/p1-r15-phase3-blind-review.test.mjs
// Structural guards for R15 Phase 3 blind review panel & zero-truncation four-axis SVG.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const readText = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

test('static_whitelist registers quality_review_panel.js and quality_review_panel.css', () => {
  assert.deepEqual(
    STATIC_ASSETS.get('/quality_review_panel.js'),
    ['quality_review_panel.js', 'application/javascript'],
  );
  assert.deepEqual(
    STATIC_ASSETS.get('/quality_review_panel.css'),
    ['quality_review_panel.css', 'text/css'],
  );
});

test('quality_review_panel enforces blind rendering and zero reverse-lookup DOM attributes', () => {
  const src = readText('src/ui/static/quality_review_panel.js');
  assert.doesNotMatch(src, /data-candidate|data-actor|data-author|data-work|data-owner/i);
  assert.doesNotMatch(src, /DELETE\s+|删除记录|移除负结果/);
  assert.match(src, /formatAnonymousCandidateLabel/);
  assert.match(src, /候选\$\{CODENAMES\[i\]\}/);
  assert.match(src, /qr-blind-review-panel/);
  assert.match(src, /qr-ranking-section/);
  assert.match(src, /qr-negative-section/);
  assert.match(src, /\/api\/quality\/verdict/);
  assert.match(src, /\/api\/quality\/ranking/);
  assert.match(src, /\/api\/quality\/negative/);
});

test('studio_shell mounts quality_review_panel on /story-map and strips it on /world', () => {
  const shell = readText('src/ui/static/studio_shell.js');
  assert.match(shell, /renderQualityReviewPanel/);
  assert.match(shell, /loadQualityReviewData/);
  assert.match(shell, /'qr-blind-review-panel'/);
  assert.match(shell, /\/quality_review_panel\.css/);
});

test('story_map_viz renderAxisLayoutSvg wraps labels with tspan and removes ellipsis truncation', () => {
  const viz = readText('src/ui/static/story_map_viz.js');
  assert.doesNotMatch(viz, /fitLabelToBox/);
  assert.doesNotMatch(viz, /const ellipsis = '…'/);
  assert.match(viz, /wrapLabelToLines/);
  assert.match(viz, /mkSvg\('tspan'/);
  assert.match(viz, /'data-truncated': 'false'/);
});

test('new/modified files respect <= 140 columns and server stays <= 1180 lines', () => {
  const files = [
    'src/ui/static/quality_review_panel.js',
    'src/ui/static/quality_review_panel.css',
    'src/ui/static_whitelist.mjs',
    'scripts/p1-r15-phase3-blind-review.mjs',
    'test/p1-r15-phase3-blind-review.test.mjs',
  ];
  for (const rel of files) {
    const lines = readText(rel).split(/\r?\n/);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} length ${line.length} > 140`);
    });
  }
  const serverLines = readText('src/ui/mondstadt_rpg_server.mjs').split(/\r?\n/).length;
  assert.ok(serverLines <= 1180, `server line count ${serverLines} > 1180`);
});
