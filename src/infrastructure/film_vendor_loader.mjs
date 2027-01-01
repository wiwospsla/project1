import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_VENDOR_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'ui',
  'static',
  'vendor',
);

export function loadDefaultVendorBundlesNode(vendorDir = DEFAULT_VENDOR_DIR) {
  const readIf = (rel) => {
    const p = join(vendorDir, rel);
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  return {
    animeJs: readIf('animejs/anime.umd.min.js'),
    animeLicense: readIf('animejs/LICENSE.md'),
    vttJs: readIf('vttjs/vtt.min.js'),
    vttLicense: readIf('vttjs/LICENSE'),
  };
}
