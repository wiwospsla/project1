// Worker thread entry for offline bge-small-zh-v1.5 ONNX wasm embedding.
// Receives { id, texts, vendorDir, modelDir } and replies with { id, vectors } or { id, error }.
// Keeps all onnxruntime-web WASM loading and inference off the main Node.js event loop.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import {
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  checkVendorFiles,
  createLocalEmbedderAdapter,
} from '../core/local_embedder.mjs';
import { existsSync } from 'node:fs';

const sessions = new Map();

function makeError(code, message) {
  return {
    code: String(code || 'LOCAL_EMBED_ERROR'),
    message: String(message || code || 'local_embed_error'),
  };
}

async function loadAdapter(vendorDir, modelDir) {
  const resolvedVendor = resolve(vendorDir);
  const resolvedModel = resolve(modelDir);
  const key = `${resolvedVendor}|${resolvedModel}`;
  if (sessions.has(key)) return sessions.get(key);

  const init = (async () => {
    const status = checkVendorFiles((p) => existsSync(p), resolvedVendor, resolvedModel);
    if (!status.available) {
      const err = new Error(status.reason || 'local_embedder_unavailable');
      err.code = 'LOCAL_EMBED_UNAVAILABLE';
      throw err;
    }

    const tokEntry = pathToFileURL(join(resolvedVendor, 'tokenizers/tokenizers.min.js')).href;
    const ortEntry = pathToFileURL(join(resolvedVendor, 'ort/ort.wasm.bundle.min.js')).href;
    const tokJsonPath = join(resolvedModel, 'tokenizer.json');
    const tokCfgPath = join(resolvedModel, 'tokenizer_config.json');
    const wasmPath = join(resolvedVendor, 'ort/ort-wasm-simd-threaded.wasm');
    const modelPath = join(resolvedModel, 'model_quantized.onnx');

    const [tokMod, ort] = await Promise.all([import(tokEntry), import(ortEntry)]);
    if (typeof tokMod?.Tokenizer !== 'function') {
      const err = new Error('local_embedder_tokenizer_missing');
      err.code = 'LOCAL_EMBED_INIT_FAILED';
      throw err;
    }
    if (!ort?.InferenceSession || !ort?.Tensor || !ort?.env?.wasm) {
      const err = new Error('local_embedder_ort_missing');
      err.code = 'LOCAL_EMBED_INIT_FAILED';
      throw err;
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

    return createLocalEmbedderAdapter({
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
  })();

  sessions.set(key, init);
  init.catch(() => {
    if (sessions.get(key) === init) sessions.delete(key);
  });
  return init;
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    const id = msg?.id;
    try {
      const texts = Array.isArray(msg?.texts) ? msg.texts : [];
      const vendorDir = msg?.vendorDir || workerData?.vendorDir || '';
      const modelDir = msg?.modelDir || workerData?.modelDir || '';
      if (!vendorDir || !modelDir) {
        parentPort.postMessage({ id, error: makeError('LOCAL_EMBED_BAD_REQUEST', 'missing vendorDir or modelDir') });
        return;
      }
      const adapter = await loadAdapter(vendorDir, modelDir);
      const vectors = [];
      for (const item of texts) {
        vectors.push(await adapter.embed(item));
      }
      parentPort.postMessage({ id, vectors, dim: adapter.dim, model: LOCAL_EMBED_MODEL });
    } catch (err) {
      const code = err?.code || 'LOCAL_EMBED_ERROR';
      const message = err?.message || String(err || 'local_embed_error');
      parentPort.postMessage({ id, error: makeError(code, message) });
    }
  });
}
