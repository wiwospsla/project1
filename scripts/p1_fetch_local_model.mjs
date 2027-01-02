// Offline fetch & SHA-256 verification script for BAAI/bge-small-zh-v1.5 (Xenova ONNX quantized).
// Model weights stay outside Git under data/models/bge-small-zh-v1.5/ (gitignored).
// Usage:
//   node scripts/p1_fetch_local_model.mjs [--verify] [--dir <targetDir>]
//   node scripts/p1_fetch_local_model.mjs --download [--dir <targetDir>]
// Zero embedded weights; every line <= 140 columns.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MODEL_DIR = resolve(SCRIPT_DIR, '../data/models/bge-small-zh-v1.5');
export const MODEL_BASE_URL = 'https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main';

export const MODEL_MANIFEST = Object.freeze([
  {
    name: 'model_quantized.onnx',
    remotePath: 'onnx/model_quantized.onnx',
    size: 24010842,
    sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
  },
  {
    name: 'tokenizer.json',
    remotePath: 'tokenizer.json',
    size: 439125,
    sha256: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  },
  {
    name: 'tokenizer_config.json',
    remotePath: 'tokenizer_config.json',
    size: 367,
    sha256: 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  },
  {
    name: 'config.json',
    remotePath: 'config.json',
    size: 716,
    sha256: 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  },
  {
    name: 'LICENSE',
    remotePath: 'LICENSE',
    size: 1105,
    sha256: '739026ca178a6fe3bb7d0eec4c0712330e90ad3def80e37f6fc2c4bcbf858fe1',
  },
]);

function sha256OfBuffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  let download = false;
  let targetDir = (process.env.P1_LOCAL_MODEL_DIR || '').trim() || DEFAULT_MODEL_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--download') download = true;
    else if (arg === '--verify') download = false;
    else if (arg === '--dir' && argv[i + 1]) {
      targetDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      targetDir = resolve(arg.slice('--dir='.length));
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, download, targetDir };
    } else {
      throw new Error(`unknown_arg:${arg}`);
    }
  }
  return { help: false, download, targetDir: resolve(targetDir) };
}

function printOfflineInstructions(targetDir) {
  console.log(`Target directory: ${targetDir}`);
  console.log('Offline install steps (weights are excluded from Git):');
  console.log('  1. Run: node scripts/p1_fetch_local_model.mjs --download');
  console.log('  2. Or manually fetch each file into the target directory:');
  for (const item of MODEL_MANIFEST) {
    const url = `${MODEL_BASE_URL}/${item.remotePath}`;
    console.log(`     - ${item.name} (${item.size} bytes) <- ${url}`);
    console.log(`       expected sha256: ${item.sha256}`);
  }
  console.log('  3. Verify: node scripts/p1_fetch_local_model.mjs --verify');
}

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(destPath, buf);
  return buf;
}

export async function runFetchLocalModel(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printOfflineInstructions(opts.targetDir);
    return 0;
  }

  if (opts.download) {
    mkdirSync(opts.targetDir, { recursive: true });
    for (const item of MODEL_MANIFEST) {
      const destPath = join(opts.targetDir, item.name);
      const url = `${MODEL_BASE_URL}/${item.remotePath}`;
      if (existsSync(destPath)) {
        const existingHash = sha256OfBuffer(readFileSync(destPath));
        if (existingHash === item.sha256) {
          console.log(`[SKIP] ${item.name} already verified (${existingHash})`);
          continue;
        }
      }
      console.log(`[GET]  ${url} -> ${destPath}`);
      try {
        await downloadFile(url, destPath);
      } catch (err) {
        console.error(`[FAIL] Download failed for ${item.name}: ${err?.message || err}`);
        console.error('Hint: check network/proxy, or download manually from the URL above.');
        printOfflineInstructions(opts.targetDir);
        return 1;
      }
    }
  }

  let failed = 0;
  console.log(`Verifying model directory: ${opts.targetDir}`);
  for (const item of MODEL_MANIFEST) {
    const filePath = join(opts.targetDir, item.name);
    if (!existsSync(filePath)) {
      console.error(`[MISS] ${item.name} (expected ${item.sha256})`);
      failed += 1;
      continue;
    }
    const buf = readFileSync(filePath);
    const actualHash = sha256OfBuffer(buf);
    if (actualHash !== item.sha256 || buf.length !== item.size) {
      console.error(`[FAIL] ${item.name}`);
      console.error(`       expected: ${item.sha256} (${item.size} bytes)`);
      console.error(`       actual:   ${actualHash} (${buf.length} bytes)`);
      failed += 1;
    } else {
      console.log(`[OK]   ${item.name} ${actualHash} (${buf.length} bytes)`);
    }
  }

  if (failed > 0) {
    console.error(`Verification failed: ${failed}/${MODEL_MANIFEST.length} file(s) missing or invalid.`);
    if (!opts.download) {
      printOfflineInstructions(opts.targetDir);
    }
    return 1;
  }
  console.log(`Verified ${MODEL_MANIFEST.length}/${MODEL_MANIFEST.length} files OK.`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runFetchLocalModel()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[ERR] ${err?.message || err}`);
      process.exitCode = 1;
    });
}
