import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const LINE_SPLIT = /\r?\n/;

const TARGET_FILES = [
  'src/ui/static/subject_panel.css',
  'src/ui/static/story_compass.css',
  'src/ui/static/life_panel.css',
];

const LIGHT_OVERRIDE_RES = [
  /:root\s*\{[^}]*--p1-ink\s*:\s*#233c37/i,
  /:root\s*\{[^}]*--p1-ink-muted\s*:\s*#5a5243/i,
  /:root\s*\{[^}]*--p1-pine-deep\s*:\s*#193e38/i,
  /:root\s*\{[^}]*--p1-gold-bright\s*:\s*#b88446/i,
  /:root\s*\{/i,
];

const LIGHT_LITERAL_RE = /#(?:fffdf8|faf7ef|efeadd|f4efe3|edf3e9|eee6d1|fbf4e3|233c37|5a5243|193e38|b88446)\b/i;

test('component CSS files do not override :root with light theme tokens', () => {
  for (const rel of TARGET_FILES) {
    const css = read(rel);
    for (const re of LIGHT_OVERRIDE_RES) {
      assert.doesNotMatch(css, re, `${rel} must not match ${re}`);
    }
    assert.doesNotMatch(css, LIGHT_LITERAL_RE, `${rel} must not retain hardcoded light-theme hex literals`);
  }
});

test('component CSS files consume dark DTCG --p1-color-* tokens and use dark color-scheme', () => {
  for (const rel of TARGET_FILES) {
    const css = read(rel);
    assert.match(css, /var\(--p1-color-/, `${rel} must consume var(--p1-color-*)`);
    assert.match(css, /color-scheme\s*:\s*dark/i, `${rel} must declare color-scheme: dark`);
    assert.doesNotMatch(css, /color-scheme\s*:\s*light/i, `${rel} must not declare color-scheme: light`);
  }
});

test('oc_lab.css consumes dark ink and on-accent tokens for title and primary button', () => {
  const css = read('src/ui/static/oc_lab.css');
  const titleMatch = /\.oc-lab-title\s*\{([^}]*)\}/.exec(css);
  assert.ok(titleMatch, 'oc_lab.css must define .oc-lab-title');
  assert.match(titleMatch[1], /var\(--p1-color-/, '.oc-lab-title must consume var(--p1-color-*');
  assert.doesNotMatch(titleMatch[1], /var\(--p1-pine-deep\b/, '.oc-lab-title must not use --p1-pine-deep');

  const primaryMatch = /\.oc-btn\.primary\s*\{([^}]*)\}/.exec(css);
  assert.ok(primaryMatch, 'oc_lab.css must define .oc-btn.primary');
  assert.match(primaryMatch[1], /var\(--p1-on-accent\b/, '.oc-btn.primary must consume var(--p1-on-accent');
  assert.doesNotMatch(primaryMatch[1], /var\(--p1-header-ink\b/, '.oc-btn.primary must not use --p1-header-ink');

  assert.doesNotMatch(css, /color-scheme\s*:\s*light/i, 'oc_lab.css must not declare color-scheme: light');
  assert.doesNotMatch(css, /rgba\(\s*255\s*,\s*253\s*,\s*248/i, 'oc_lab.css must not retain warm-white rgba bg');
  assert.doesNotMatch(css, /#f2cec2\b/i, 'oc_lab.css must not retain light danger hover bg');
});

test('component CSS files and this test respect 140-column line limit', () => {
  const checked = [...TARGET_FILES, 'src/ui/static/oc_lab.css', 'test/r11_root_scope.test.mjs'];
  for (const rel of checked) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${rel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
});
