// Pure deterministic local character n-gram hash embedding for offline hybrid memory recall.
// Zero IO, zero clock, zero randomness, zero network, <= 140 cols per line.

export const EMBED_DIM = 256;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const WS_RE = /\s+/g;

function fnv1a32(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function addFeature(vec, token, weight) {
  if (!token) return;
  const h1 = fnv1a32(token, 0x811c9dc5);
  const h2 = fnv1a32(token, 0x9e3779b1);
  const idx = h1 % EMBED_DIM;
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

function extractFeatures(rawText) {
  const clean = String(rawText || '').trim().toLowerCase().replace(WS_RE, ' ');
  if (!clean) return [];
  const features = [];

  // Word-level unigrams, char bigrams, and char trigrams (no single-char noise).
  const parts = clean.split(' ').filter(Boolean);
  for (const part of parts) {
    features.push([`w:${part}`, 1.2]);
    if (part.length >= 2 && part.length <= 48) {
      for (let i = 0; i + 2 <= part.length; i += 1) {
        const bg = part.slice(i, i + 2);
        const w = CJK_RE.test(bg) ? 1.4 : 0.9;
        features.push([`b:${bg}`, w]);
      }
    }
    if (part.length >= 3 && part.length <= 48) {
      for (let i = 0; i + 3 <= part.length; i += 1) {
        const tg = part.slice(i, i + 3);
        const w = CJK_RE.test(tg) ? 1.5 : 1.0;
        features.push([`t:${tg}`, w]);
      }
    }
    if (part.length === 1 && CJK_RE.test(part)) {
      features.push([`c:${part}`, 0.8]);
    }
  }
  return features;
}

export function embedText(text) {
  const vec = new Array(EMBED_DIM).fill(0);
  const features = extractFeatures(text);
  if (!features.length) return vec;

  for (const [feat, weight] of features) {
    addFeature(vec, feat, weight);
  }

  let normSq = 0;
  for (let i = 0; i < EMBED_DIM; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq === 0) return vec;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < EMBED_DIM; i += 1) {
    vec[i] *= invNorm;
  }
  return vec;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}
