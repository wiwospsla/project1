import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const LINE_SPLIT = /\r?\n/;

const TARGET_CSS_FILES = [
  'src/ui/static/mondstadt_rpg.css',
  'src/ui/static/studio_shell.css',
  'src/ui/static/director.css',
  'src/ui/static/oc_gallery.css',
];

const REQUIRED_ROOT_TOKENS = [
  '--p1-color-bg',
  '--p1-color-surface',
  '--p1-color-surface-raised',
  '--p1-color-border',
  '--p1-color-ink',
  '--p1-color-ink-muted',
  '--p1-color-accent',
  '--p1-color-accent-alt',
  '--p1-color-line',
];

const WARM_WHITE_CARD_BG_RE =
  /background(?:-color)?\s*:[^;{}]*#(?:fff|ffffff|f8f8f8|fafafa|fffdf8|faf7ef|faf8f0)(?:[0-9a-f]{2})?\b/i;

function extractBlock(css, selectorRe) {
  const m = selectorRe.exec(css);
  if (!m) return null;
  const openIdx = css.indexOf('{', m.index);
  if (openIdx < 0) return null;
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openIdx, i + 1);
    }
  }
  return null;
}

test('mondstadt_rpg.css defines :root --p1-color-* dark fallbacks at top', () => {
  const css = read('src/ui/static/mondstadt_rpg.css');
  const head = css.slice(0, 2400);
  const rootBlock = extractBlock(head, /:root\s*\{/);
  assert.ok(rootBlock, 'expected :root block near top of mondstadt_rpg.css');
  for (const tok of REQUIRED_ROOT_TOKENS) {
    assert.ok(
      rootBlock.includes(`${tok}:`),
      `mondstadt_rpg.css :root missing fallback for ${tok}`,
    );
  }
});

test('all four target CSS files consume var(--p1-color-*) on main surfaces', () => {
  const checks = [
    ['src/ui/static/mondstadt_rpg.css', [
      /\bbody\s*\{/,
      /\.director-panel\s*\{/,
      /\.author-panel-card\s*\{/,
      /\.invite-card\s*\{/,
      /\.vn-saves-panel\s*\{/,
    ]],
    ['src/ui/static/studio_shell.css', [
      /(?:^|\n)\.ss-app\s*\{/,
      /(?:^|\n)\.ss-panel\s*\{/,
      /(?:^|\n)\.ss-card\s*\{/,
      /(?:^|\n)\.ss-modal\s*\{/,
      /(?:^|\n)\.ss-left\s*\{/,
      /(?:^|\n)\.ss-right\s*\{/,
      /(?:^|\n)\.ss-center\s*\{/,
      /(?:^|\n)\.ss-timeline\s*\{/,
    ]],
    ['src/ui/static/director.css', [
      /\bbody\s*\{/,
      /#story-map\s*\{/,
      /#publish-dialog\s*\{/,
      /\bsection\s*\{/,
      /\.tl-inspector\s*\{/,
    ]],
    ['src/ui/static/oc_gallery.css', [
      /(?:^|\n)\.oc-page\s*\{/,
      /(?:^|\n)#oc-gallery\s*\{/,
      /(?:^|\n)#oc-gallery\s+aside\s*\{/,
      /(?:^|\n)#oc-gallery\s+article\s*\{/,
      /(?:^|\n)#oc-gallery\s+\.oc-live\s*\{/,
    ]],
  ];

  for (const [rel, selectors] of checks) {
    const css = read(rel);
    for (const selRe of selectors) {
      const block = extractBlock(css, selRe);
      assert.ok(block, `${rel} missing rule matching ${selRe}`);
      assert.ok(
        block.includes('var(--p1-color-'),
        `${rel} rule ${selRe} must consume var(--p1-color-*)`,
      );
    }
  }
});

test('no target CSS file uses warm-white hexes as card backgrounds', () => {
  const hits = [];
  for (const rel of TARGET_CSS_FILES) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      if (WARM_WHITE_CARD_BG_RE.test(line)) {
        hits.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `found warm-white card backgrounds:\n${hits.join('\n')}`);
});

test('oc_gallery.html loads style_tokens_client.js', () => {
  const html = read('src/ui/static/oc_gallery.html');
  assert.match(html, /<script[^>]+src=["']\/style_tokens_client\.js["']/);
});

test('modified token lines and new files respect 140-column limit and server cap', () => {
  const fullCheckFiles = [
    'src/ui/static/mondstadt_rpg.css',
    'src/ui/static/oc_gallery.html',
    'test/r11_tokens_unification.test.mjs',
  ];
  for (const rel of fullCheckFiles) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${rel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
  for (const rel of TARGET_CSS_FILES) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      if (!line.includes('var(--p1-color-')) return;
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${rel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
  const serverLines = read('src/ui/mondstadt_rpg_server.mjs').split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1250, `mondstadt_rpg_server.mjs has ${serverLines} lines (max 1250)`);
});

test('start_here.css defines dark :root --p1-color-* fallbacks and consumes them', () => {
  const css = read('src/ui/static/start_here.css');
  const rootBlock = extractBlock(css.slice(0, 2400), /:root\s*\{/);
  assert.ok(rootBlock, 'expected :root block near top of start_here.css');
  for (const tok of REQUIRED_ROOT_TOKENS) {
    assert.ok(
      rootBlock.includes(`${tok}:`),
      `start_here.css :root missing fallback for ${tok}`,
    );
  }
  assert.ok(
    rootBlock.includes('--p1-on-accent:'),
    'start_here.css :root missing fallback for --p1-on-accent',
  );
  const surfaceSelectors = [
    /\bbody\s*\{/,
    /\.resume,\.person\s*\{/,
    /\.quick-links a\s*\{/,
    /\.backup-strip\s*\{/,
    /\.play\s*\{/,
    /(?:^|\n)input,#more\s*\{/,
  ];
  for (const selRe of surfaceSelectors) {
    const block = extractBlock(css, selRe);
    assert.ok(block, `start_here.css missing rule matching ${selRe}`);
    assert.ok(
      block.includes('var(--p1-color-'),
      `start_here.css rule ${selRe} must consume var(--p1-color-*)`,
    );
  }
});

test('start_here.css contains no warm-white light paper background', () => {
  const css = read('src/ui/static/start_here.css');
  assert.doesNotMatch(css, /#faf7ef\b/i);
  assert.doesNotMatch(css, /rgb\(\s*250\s*,\s*247\s*,\s*239\s*\)/i);
  assert.doesNotMatch(css, WARM_WHITE_CARD_BG_RE);
});

test('start_here.html loads style_tokens_client.js', () => {
  const html = read('src/ui/static/start_here.html');
  assert.match(html, /<script[^>]+src=["']\/style_tokens_client\.js["']/);
});

test('start_here.css and start_here.html respect 140-column limit', () => {
  for (const rel of ['src/ui/static/start_here.css', 'src/ui/static/start_here.html']) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${rel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
});

function parseRootTokens(css) {
  const rootBlock = extractBlock(css.slice(0, 2400), /:root\s*\{/);
  assert.ok(rootBlock, 'expected :root block near top of mondstadt_rpg.css');
  const map = new Map();
  for (const m of rootBlock.matchAll(/(--p1-color-[a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/g)) {
    map.set(m[1], m[2].toLowerCase());
  }
  return map;
}

function relativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((idx) => parseInt(clean.slice(idx, idx + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

test('intent_front_door disabled buttons use explicit dark tokens >= 4.5:1 without opacity', async () => {
  const { INTENT_FRONT_DOOR_CSS } = await import('../src/ui/static/intent_front_door.js');
  const disabledBlock = extractBlock(INTENT_FRONT_DOOR_CSS, /#intent-front-door\s+\.ifd-btn\[disabled\]/);
  assert.ok(disabledBlock, 'expected disabled button rule in INTENT_FRONT_DOOR_CSS');
  assert.doesNotMatch(disabledBlock, /\bopacity\b/i, 'disabled button rule must not use opacity');

  assert.match(
    INTENT_FRONT_DOOR_CSS,
    /\.ifd-btn--primary\[disabled\]/,
    'expected .ifd-btn--primary[disabled] rule so confirm button does not stay on accent background',
  );

  const primaryDisabledBlock = extractBlock(
    INTENT_FRONT_DOOR_CSS,
    /#intent-front-door\s+\.ifd-btn--primary\[disabled\]/,
  );
  assert.ok(primaryDisabledBlock, 'expected rule block covering .ifd-btn--primary[disabled]');
  assert.doesNotMatch(primaryDisabledBlock, /\bopacity\b/i, 'primary disabled rule must not use opacity');

  const withoutVars = disabledBlock.replace(/var\(\s*--p1-(?:color-)?[a-z-]+(?:\s*,[^)]*)?\)/g, '');
  assert.doesNotMatch(withoutVars, /#[0-9a-fA-F]{3,8}\b/, 'disabled rule must not use raw hex outside var()');
  assert.match(disabledBlock, /var\(--p1-color-surface-raised,\s*#262d38\)/);
  assert.match(disabledBlock, /var\(--p1-color-ink-muted,\s*#a9b4c0\)/);
  assert.match(disabledBlock, /var\(--p1-color-border,\s*#343d4b\)/);

  const primaryWithoutVars = primaryDisabledBlock.replace(/var\(\s*--p1-(?:color-)?[a-z-]+(?:\s*,[^)]*)?\)/g, '');
  assert.doesNotMatch(
    primaryWithoutVars,
    /#[0-9a-fA-F]{3,8}\b/,
    'primary disabled rule must not use raw hex outside var()',
  );

  const tokens = parseRootTokens(read('src/ui/static/mondstadt_rpg.css'));
  const inkMuted = tokens.get('--p1-color-ink-muted');
  const surfaceRaised = tokens.get('--p1-color-surface-raised');
  const surface = tokens.get('--p1-color-surface');
  assert.ok(inkMuted && surfaceRaised && surface, 'expected dark :root hex fallbacks in mondstadt_rpg.css');

  const ratioRaised = contrastRatio(inkMuted, surfaceRaised);
  const ratioSurface = contrastRatio(inkMuted, surface);
  assert.ok(
    ratioRaised >= 4.5,
    `ink-muted (${inkMuted}) vs surface-raised (${surfaceRaised}) contrast ${ratioRaised.toFixed(2)} < 4.5`,
  );
  assert.ok(
    ratioSurface >= 4.5,
    `ink-muted (${inkMuted}) vs surface (${surface}) contrast ${ratioSurface.toFixed(2)} < 4.5`,
  );
});
