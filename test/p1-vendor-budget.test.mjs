import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const VENDOR_ROOTS = [
  'src/core/vendor',
  'src/ui/static/vendor',
];

// Budget ceilings set per Opus #26 item 2 / Opus #27 item 3 (baseline 2027-01-03: 967 files / ~24.39 MB).
const MAX_VENDOR_FILES = 1000;
const MAX_VENDOR_BYTES = 30 * 1024 * 1024;
const TOP_N = 8;

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function walkDir(dir, stats) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkDir(fullPath, stats);
    } else if (ent.isFile()) {
      stats.files += 1;
      stats.bytes += fs.statSync(fullPath).size;
    }
  }
}

function collectVendorMetrics() {
  let totalFiles = 0;
  let totalBytes = 0;
  const entries = [];

  for (const relRoot of VENDOR_ROOTS) {
    const absRoot = path.join(REPO_ROOT, relRoot);
    if (!fs.existsSync(absRoot)) continue;
    for (const ent of fs.readdirSync(absRoot, { withFileTypes: true })) {
      const fullPath = path.join(absRoot, ent.name);
      const stats = { name: `${relRoot}/${ent.name}`, files: 0, bytes: 0 };
      if (ent.isDirectory()) {
        walkDir(fullPath, stats);
      } else if (ent.isFile()) {
        stats.files = 1;
        stats.bytes = fs.statSync(fullPath).size;
      }
      entries.push(stats);
      totalFiles += stats.files;
      totalBytes += stats.bytes;
    }
  }

  return { totalFiles, totalBytes, entries };
}

function formatTopLibraries(entries, key) {
  return [...entries]
    .sort((a, b) => b[key] - a[key])
    .slice(0, TOP_N)
    .map((e, i) => `  ${i + 1}. ${e.name}: ${e.files} files, ${formatMB(e.bytes)} (${e.bytes} B)`)
    .join('\n');
}

function buildRemediationGuide(metrics) {
  return [
    'Disposal guide (Opus #26 / docs/P1_VENDOR_DEBT.md):',
    '  1. Prune unreachable files/subdirs first (e.g. music-metadata lib/write/, unused codecs/parsers).',
    '  2. Convert heavy optional libs/runtimes to dynamic import / on-demand loading outside core vendor.',
    '  3. Or replace large models/bundles with lighter equivalents; keep dependencies={} (vendor-only).',
    '  4. If an exception or on-demand plan is adopted, record it in THIRD_PARTY_NOTICES.md and P1_VENDOR_DEBT.md.',
    'Top 8 by bytes:',
    formatTopLibraries(metrics.entries, 'bytes'),
    'Top 8 by file count:',
    formatTopLibraries(metrics.entries, 'files'),
  ].join('\n');
}

test('vendor directories stay within file count and byte budgets', (t) => {
  const start = performance.now();
  const metrics = collectVendorMetrics();
  const elapsedMs = Math.round(performance.now() - start);

  t.diagnostic(
    `vendor total: ${metrics.totalFiles}/${MAX_VENDOR_FILES} files, ` +
    `${formatMB(metrics.totalBytes)}/${formatMB(MAX_VENDOR_BYTES)} ` +
    `(${metrics.totalBytes} B), scanned in ${elapsedMs} ms`,
  );
  t.diagnostic(`top ${TOP_N} by bytes:\n${formatTopLibraries(metrics.entries, 'bytes')}`);
  t.diagnostic(`top ${TOP_N} by files:\n${formatTopLibraries(metrics.entries, 'files')}`);

  if (metrics.totalFiles > MAX_VENDOR_FILES) {
    const excess = metrics.totalFiles - MAX_VENDOR_FILES;
    assert.fail(
      `vendor file count exceeded: current=${metrics.totalFiles}, ` +
      `limit=${MAX_VENDOR_FILES}, excess=+${excess} files.\n` +
      '请按可达性剔除，或在 notices 记录按需加载方案。\n' +
      buildRemediationGuide(metrics),
    );
  }

  if (metrics.totalBytes > MAX_VENDOR_BYTES) {
    const excess = metrics.totalBytes - MAX_VENDOR_BYTES;
    assert.fail(
      `vendor total bytes exceeded: current=${metrics.totalBytes} B (${formatMB(metrics.totalBytes)}), ` +
      `limit=${MAX_VENDOR_BYTES} B (${formatMB(MAX_VENDOR_BYTES)}), ` +
      `excess=+${excess} B (+${formatMB(excess)}).\n` +
      '请按可达性剔除，或在 notices 记录按需加载方案。\n' +
      buildRemediationGuide(metrics),
    );
  }
});

test('package.json keeps dependencies empty (vendor-only policy)', () => {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = pkg.dependencies ?? {};
  assert.deepEqual(
    deps,
    {},
    `package.json dependencies must stay {} under vendor-only policy; got: ${JSON.stringify(deps)}`,
  );
});
