// Node.js offline runtime loader for the bge-small-zh-v1.5 ONNX embedder.
// Uses onnxruntime-web (MIT, wasm) + @huggingface/tokenizers (Apache-2.0). Zero network access.
// Model weights live outside src/ (data/models/bge-small-zh-v1.5 or P1_LOCAL_MODEL_DIR).
// Lazy-loads and caches the ONNX session inside the current Node process.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  checkVendorFiles,
  createLocalEmbedderAdapter,
} from '../core/local_embedder.mjs';

export { LOCAL_EMBED_DIM, LOCAL_EMBED_MODEL };

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_VENDOR_DIR = resolve(MODULE_DIR, '../core/vendor/local_embedder');
export const DEFAULT_MODEL_DIR = resolve(MODULE_DIR, '../../data/models/bge-small-zh-v1.5');
export const LEGACY_VENDOR_MODEL_DIR = resolve(DEFAULT_VENDOR_DIR, 'bge-small-zh-v1.5');

let cachedPromise = null;
let cachedKey = '';

/**
 * Resolve model directory priority:
 * 1) Explicit modelDir arg
 * 2) process.env.P1_LOCAL_MODEL_DIR
 * 3) <repo>/data/models/bge-small-zh-v1.5
 * 4) Legacy <vendorDir>/bge-small-zh-v1.5 (if present on disk)
 */
export function resolveLocalModelDir(modelDir, vendorDir = DEFAULT_VENDOR_DIR) {
  if (modelDir) return resolve(modelDir);
  const envDir = (process.env.P1_LOCAL_MODEL_DIR || '').trim();
  if (envDir) return resolve(envDir);
  if (existsSync(DEFAULT_MODEL_DIR)) return DEFAULT_MODEL_DIR;
  const legacyDir = resolve(vendorDir, 'bge-small-zh-v1.5');
  if (existsSync(legacyDir)) return legacyDir;
  return DEFAULT_MODEL_DIR;
}

/**
 * Synchronously checks whether every required local runtime and model file exists on disk.
 * Performs no network IO and does not load WASM or ONNX weights.
 */
export function isLocalEmbedderAvailable(vendorDir = DEFAULT_VENDOR_DIR, modelDir) {
  const resolvedVendor = resolve(vendorDir || DEFAULT_VENDOR_DIR);
  const resolvedModel = resolveLocalModelDir(modelDir, resolvedVendor);
  return checkVendorFiles((p) => existsSync(p), resolvedVendor, resolvedModel);
}

/**
 * Lazily initializes and caches the offline ONNX embedder ({ embed, embedMany, dim, model }).
 * Throws if runtime/model files are missing or if ONNX/tokenizer initialization fails.
 */
export async function createLocalEmbedder(options = {}) {
  const vendorDir = resolve(options.vendorDir || DEFAULT_VENDOR_DIR);
  const modelDir = resolveLocalModelDir(options.modelDir, vendorDir);
  const cacheKey = `${vendorDir}|${modelDir}`;
  const useCache = options.cache !== false && !options.vendorDir && !options.modelDir;
  if (useCache && cachedPromise && cachedKey === cacheKey) {
    return cachedPromise;
  }

  const init = (async () => {
    const status = isLocalEmbedderAvailable(vendorDir, modelDir);
    if (!status.available) {
      throw new Error(status.reason || 'local_embedder_unavailable');
    }

    const tokEntry = pathToFileURL(join(vendorDir, 'tokenizers/tokenizers.min.js')).href;
    const ortEntry = pathToFileURL(join(vendorDir, 'ort/ort.wasm.bundle.min.js')).href;
    const tokJsonPath = join(modelDir, 'tokenizer.json');
    const tokCfgPath = join(modelDir, 'tokenizer_config.json');
    const wasmPath = join(vendorDir, 'ort/ort-wasm-simd-threaded.wasm');
    const modelPath = join(modelDir, 'model_quantized.onnx');

    const [tokMod, ort] = await Promise.all([import(tokEntry), import(ortEntry)]);
    if (typeof tokMod?.Tokenizer !== 'function') {
      throw new Error('local_embedder_tokenizer_missing');
    }
    if (!ort?.InferenceSession || !ort?.Tensor || !ort?.env?.wasm) {
      throw new Error('local_embedder_ort_missing');
    }

    const tokJson = JSON.parse(readFileSync(tokJsonPath, 'utf8'));
    const tokCfg = JSON.parse(readFileSync(tokCfgPath, 'utf8'));
    const tokenizer = new tokMod.Tokenizer(tokJson, tokCfg);

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmBinary = readFileSync(wasmPath);

    const modelBytes = readFileSync(modelPath);
    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    const outputName = session.outputNames[0];

    const adapter = createLocalEmbedderAdapter({
      dim: LOCAL_EMBED_DIM,
      encode: (text) => tokenizer.encode(text),
      run: async ({ ids, attentionMask }) => {
        const len = ids.length;
        const inputIds = BigInt64Array.from(ids.map((x) => BigInt(x)));
        const mask = BigInt64Array.from(attentionMask.map((x) => BigInt(x)));
        const tokenTypes = BigInt64Array.from(ids.map(() => 0n));
        const feeds = {
          input_ids: new ort.Tensor('int64', inputIds, [1, len]),
          attention_mask: new ort.Tensor('int64', mask, [1, len]),
          token_type_ids: new ort.Tensor('int64', tokenTypes, [1, len]),
        };
        const out = await session.run(feeds);
        const hidden = out[outputName];
        return { data: hidden.data, dims: [...hidden.dims] };
      },
    });

    return {
      dim: adapter.dim,
      model: adapter.model,
      embed: (text) => adapter.embed(text),
      async embedMany(texts) {
        const list = Array.isArray(texts) ? texts : [texts];
        const vectors = [];
        for (const item of list) {
          vectors.push(await adapter.embed(item));
        }
        return vectors;
      },
    };
  })();

  if (useCache) {
    cachedPromise = init;
    cachedKey = cacheKey;
    init.catch(() => {
      if (cachedPromise === init) {
        cachedPromise = null;
        cachedKey = '';
      }
    });
  }
  return init;
}

/**
 * Convenience helper to embed one or more texts using the cached local ONNX model.
 */
export async function embedLocal(texts, options = {}) {
  const embedder = await createLocalEmbedder(options);
  if (Array.isArray(texts)) return embedder.embedMany(texts);
  return embedder.embed(texts);
}

/**
 * Reset the in-process cached embedder instance (used in tests).
 */
export function resetLocalEmbedderCache() {
  cachedPromise = null;
  cachedKey = '';
}
