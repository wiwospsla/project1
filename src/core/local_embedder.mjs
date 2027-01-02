// Pure core helpers for the local transformer embedding adapter (bge-small-zh-v1.5, 512-dim).
// Zero IO, zero clock, zero randomness, zero network, <= 140 cols per line.
// Runtime loading (fs/wasm/onnx) lives in src/infrastructure/local_embedder_node.mjs.

export const LOCAL_EMBED_MODEL = 'Xenova/bge-small-zh-v1.5';
export const LOCAL_EMBED_DIM = 512;
export const LOCAL_EMBED_MAX_TOKENS = 512;
export const LOCAL_EMBED_RUNTIME_FILES = Object.freeze([
  'ort/ort.wasm.bundle.min.js',
  'ort/ort-wasm-simd-threaded.wasm',
  'tokenizers/tokenizers.min.js',
]);
export const LOCAL_EMBED_MODEL_FILES = Object.freeze([
  'model_quantized.onnx',
  'tokenizer.json',
  'tokenizer_config.json',
  'config.json',
]);
export const LOCAL_EMBED_REQUIRED_FILES = Object.freeze([
  ...LOCAL_EMBED_RUNTIME_FILES,
  ...LOCAL_EMBED_MODEL_FILES.map((f) => `bge-small-zh-v1.5/${f}`),
]);

/**
 * L2-normalize a numeric vector into a plain JS Array of finite floats.
 */
export function l2Normalize(rawVec) {
  const len = rawVec?.length || 0;
  if (!len) return [];
  const out = new Array(len);
  let normSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(rawVec[i]) || 0;
    out[i] = v;
    normSq += v * v;
  }
  if (normSq === 0) return out;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < len; i += 1) {
    out[i] *= invNorm;
  }
  return out;
}

/**
 * Pool hidden state tensor [1, seqLen, dim] using either 'cls' (bge default) or 'mean'.
 */
export function poolHiddenState(data, dims, { pooling = 'cls', attentionMask = null } = {}) {
  if (!data || !Array.isArray(dims) || dims.length !== 3) {
    throw new Error('local_embedder_invalid_hidden_state');
  }
  const seqLen = dims[1];
  const dim = dims[2];
  if (!seqLen || !dim || data.length < seqLen * dim) {
    throw new Error('local_embedder_truncated_hidden_state');
  }
  const pooled = new Array(dim).fill(0);
  if (pooling === 'mean') {
    let count = 0;
    for (let t = 0; t < seqLen; t += 1) {
      const m = attentionMask ? Number(attentionMask[t] ?? 0) : 1;
      if (m <= 0) continue;
      count += m;
      const base = t * dim;
      for (let d = 0; d < dim; d += 1) {
        pooled[d] += Number(data[base + d]) * m;
      }
    }
    const denom = count > 0 ? count : 1;
    for (let d = 0; d < dim; d += 1) {
      pooled[d] /= denom;
    }
    return l2Normalize(pooled);
  }
  for (let d = 0; d < dim; d += 1) {
    pooled[d] = Number(data[d]);
  }
  return l2Normalize(pooled);
}

/**
 * Check whether injected file-existence function sees runtime and model artifacts.
 * When modelDir is provided (or differs from baseDir), runtime files are checked under
 * baseDir and model weights/tokenizer files are checked directly under modelDir.
 */
export function checkVendorFiles(existsFn, baseDir = '', modelDir = '') {
  if (typeof existsFn !== 'function') {
    return { available: false, missing: [...LOCAL_EMBED_REQUIRED_FILES], reason: 'exists_fn_missing' };
  }
  const rtPrefix = baseDir ? String(baseDir).replace(/[\\/]+$/, '') + '/' : '';
  const hasSeparateModelDir = Boolean(modelDir);
  const mdlPrefix = hasSeparateModelDir
    ? String(modelDir).replace(/[\\/]+$/, '') + '/'
    : `${rtPrefix}bge-small-zh-v1.5/`;
  const missing = [];
  for (const rel of LOCAL_EMBED_RUNTIME_FILES) {
    if (!existsFn(rtPrefix + rel)) missing.push(rel);
  }
  for (const rel of LOCAL_EMBED_MODEL_FILES) {
    if (!existsFn(mdlPrefix + rel)) missing.push(`bge-small-zh-v1.5/${rel}`);
  }
  if (missing.length > 0) {
    return {
      available: false,
      missing,
      reason: `missing_local_embedder_files:${missing[0]}`,
    };
  }
  return {
    available: true,
    missing: [],
    reason: 'ready',
    model: LOCAL_EMBED_MODEL,
    dim: LOCAL_EMBED_DIM,
    version: '1.0.0',
  };
}

/**
 * Pure core wrapper factory around an already-initialized runtime { encode, run }.
 * Throws on invalid output so model_providers.embedWithProvider can degrade to local_hash.
 */
export function createLocalEmbedderAdapter({ encode, run, dim = LOCAL_EMBED_DIM, maxTokens = LOCAL_EMBED_MAX_TOKENS } = {}) {
  if (typeof encode !== 'function' || typeof run !== 'function') {
    throw new Error('local_embedder_adapter_missing_runtime');
  }
  return {
    dim,
    model: LOCAL_EMBED_MODEL,
    async embed(text) {
      const clean = String(text ?? '').trim();
      if (!clean) return new Array(dim).fill(0);
      const encoded = encode(clean);
      const rawIds = Array.isArray(encoded?.ids) ? encoded.ids : [];
      if (!rawIds.length) return new Array(dim).fill(0);
      const ids = rawIds.length > maxTokens ? rawIds.slice(0, maxTokens) : rawIds;
      const mask = ids.map(() => 1);
      const out = await run({ ids, attentionMask: mask });
      const vec = poolHiddenState(out.data, out.dims, { pooling: 'cls', attentionMask: mask });
      if (!Array.isArray(vec) || vec.length !== dim) {
        throw new Error(`local_embedder_dim_mismatch:${vec?.length ?? 0}!=${dim}`);
      }
      return vec;
    },
  };
}
