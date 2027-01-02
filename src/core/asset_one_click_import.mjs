// src/core/asset_one_click_import.mjs - R15 Phase 4 pure one-click asset import logic.
// Zero fs/path imports (IO lives in src/infrastructure/asset_import_io.mjs).
// Uses real vendored MIT/BSD libraries: file-type, image-size, chardet, iconv-lite, marked,
// music-metadata, MiniSearch (Node mirror), sentence-splitter, natural, and wink-nlp.
// Never silently creates actors for unknown subjects.
// Coordinates persist inside unified_studio_state.assetCoordinates via asset_classifier.mjs.

import crypto from 'node:crypto';
import { fileTypeFromBuffer } from './vendor/file-type/source/index.js';
import { imageSize } from './vendor/image-size/dist/esm/index.js';
import chardet from './vendor/chardet/lib/index.js';
import iconv from './vendor/iconv-lite/dist/lib/index-node.js';
import { marked } from './vendor/marked/lib/marked.esm.js';
import { parseBuffer as parseAudioBuffer } from './vendor/music-metadata/lib/index.js';
import MiniSearch from './vendor/minisearch/minisearch.min.cjs';
import { split as splitSentenceNodes } from './vendor/sentence-splitter/module/sentence-splitter.js';
import naturalDistance from './vendor/natural/lib/natural/distance/index.js';
import naturalTokenizers from './vendor/natural/lib/natural/tokenizers/index.js';
import porterStemmer from './vendor/natural/lib/natural/stemmers/porter_stemmer.js';
import winkNLP from './vendor/wink-nlp/src/wink-nlp.js';
import winkEngModel from './vendor/wink-nlp/node_modules/wink-eng-lite-web-model/dist/model.js';
import {
  ASSET_CLASSIFIER_SCHEMA,
  applyAssetClassification,
  classifyAssetCoordinate,
  planAssetClassification,
  readAssetFacts,
} from './asset_classifier.mjs';
import { computeContentKey } from './asset_pipeline.mjs';

export const IMPORT_SCHEMA = 'p1.asset_import.v1';
export const IMPORT_PROVIDER_ID = 'asset_one_click_import';
export const IMPORT_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_IMPORT_INPUT',
  INVALID_PATH: 'INVALID_IMPORT_PATH',
  PATH_FORBIDDEN: 'IMPORT_PATH_FORBIDDEN',
  FILE_NOT_FOUND: 'IMPORT_FILE_NOT_FOUND',
  EMPTY_PAYLOAD: 'EMPTY_IMPORT_PAYLOAD',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
  SUBJECT_NAME_REQUIRED: 'SUBJECT_NAME_REQUIRED',
});

const LINE_SPLIT = new RegExp('\\r?\\n');
const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const naturalWordTokenizer = new naturalTokenizers.WordTokenizer();
const winkEngine = winkNLP(winkEngModel);
const winkIts = winkEngine.its;
const STOP_WORDS = new Set([
  '今天', '明天', '昨天', '这里', '那里', '我们', '你们', '他们', '她们', '这个', '那个',
  '一个', '一些', '已经', '正在', '因为', '所以', '但是', '如果', '可以', '没有', '不是',
  '日记', '信件', '笔记', '记忆', '档案', '故事', '章节', '标题', '正文', '时间', '地点',
  '清晨', '午后', '黄昏', '夜晚', '深夜', '广场', '教堂', '城堡', '酒馆', '森林', '城市',
  '蒙德', '风花节', '骑士团', '立绘', '背景', '配乐', '音效', '素材', '演出', '舞台', '剧本',
  '关于', '来到', '回到', '出发', '看到', '听到', '记录', '发现', '准备', '开始', '结束',
  '对话', '人物', '角色', '主角', '作者', '时间轴', '图片', '音频', '文字', '文档', '文件',
]);

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toStr = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const validId = (id) => typeof id === 'string' && ID_RE.test(id);

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const s = String(item ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function baseNameOnly(filename) {
  const raw = String(filename || 'untitled.bin').replace(/\\/g, '/').replace(/\0/g, '');
  const idx = raw.lastIndexOf('/');
  return (idx >= 0 ? raw.slice(idx + 1) : raw) || 'untitled.bin';
}

function extNameOnly(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

export function stableImportEntryId(sourceSha256, filename) {
  const key = computeContentKey(Buffer.from(`${sourceSha256}|${filename}`, 'utf8'));
  return `imp_${key.slice(0, 16)}`;
}

// Convert HTML produced by marked into clean plain text deterministically.
function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|h[1-6]|li|blockquote|div|tr)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeChardetEncoding(detected) {
  const raw = String(detected || '').trim();
  const low = raw.toLowerCase();
  if (!low) return { raw: 'UTF-8', iconvName: 'utf8', fallback: true };
  if (low === 'utf-8' || low === 'utf8' || low === 'ascii') {
    return { raw: raw || 'UTF-8', iconvName: 'utf8', fallback: false };
  }
  if (low === 'gb18030' || low === 'gbk' || low === 'gb2312' || low === 'cp936') {
    return { raw, iconvName: low === 'gbk' ? 'gbk' : 'gb18030', fallback: false };
  }
  if (low === 'big5' || low === 'cp950') return { raw, iconvName: 'big5', fallback: false };
  if (low.startsWith('utf-16le')) return { raw, iconvName: 'utf16le', fallback: false };
  if (low.startsWith('utf-16be')) return { raw, iconvName: 'utf16be', fallback: false };
  if (low === 'shift_jis' || low === 'shift-jis' || low === 'sjis') {
    return { raw, iconvName: 'shiftjis', fallback: false };
  }
  if (low === 'euc-jp' || low === 'eucjp') return { raw, iconvName: 'eucjp', fallback: false };
  if (low === 'euc-kr' || low === 'euckr') return { raw, iconvName: 'euckr', fallback: false };
  if (low.startsWith('iso-8859-') || low.startsWith('windows-125')) {
    return { raw, iconvName: low, fallback: false };
  }
  if (iconv.encodingExists(low)) return { raw, iconvName: low, fallback: false };
  return { raw, iconvName: 'utf8', fallback: true };
}

export function decodeTextBytes(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  let detected = null;
  let matches = [];
  try {
    matches = chardet.analyse(buf) || [];
    detected = chardet.detect(buf);
  } catch {
    detected = null;
    matches = [];
  }
  const norm = normalizeChardetEncoding(detected);
  let text = '';
  let usedEncoding = norm.iconvName;
  let fallback = norm.fallback;
  try {
    text = iconv.decode(buf, norm.iconvName);
  } catch {
    text = buf.toString('utf8');
    usedEncoding = 'utf8';
    fallback = true;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return {
    encoding: detected || 'UTF-8',
    usedEncoding,
    fallback,
    confidence: matches[0]?.confidence ?? null,
    text,
  };
}

export function renderMarkdownFacts(markdownText) {
  const raw = String(markdownText || '');
  const html = marked.parse(raw, { async: false });
  const plainText = htmlToPlainText(html);
  const tokens = marked.lexer(raw);
  const headings = [];
  for (const tok of tokens) {
    if (tok && tok.type === 'heading' && tok.text) headings.push(String(tok.text).trim());
  }
  return {
    html,
    plainText,
    headings,
    tokenCount: tokens.length,
    engine: 'marked',
  };
}

export async function inspectMagicType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  try {
    const res = await fileTypeFromBuffer(buf);
    if (res && res.ext && res.mime) {
      return { ext: res.ext, mime: res.mime, source: 'file-type' };
    }
  } catch {
    // Fall through to null; caller decides text vs other.
  }
  return null;
}

export function inspectImageFacts(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const res = imageSize(buf);
  return {
    width: res.width ?? null,
    height: res.height ?? null,
    type: res.type ?? null,
    orientation: res.orientation ?? null,
    engine: 'image-size',
  };
}

export async function inspectAudioFacts(bytes, mimeType = '') {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const opts = mimeType ? { mimeType } : {};
  const meta = await parseAudioBuffer(buf, opts);
  const fmt = meta?.format || {};
  const common = meta?.common || {};
  return {
    container: fmt.container ?? null,
    codec: fmt.codec ?? null,
    duration: typeof fmt.duration === 'number' && Number.isFinite(fmt.duration)
      ? Number(fmt.duration.toFixed(4))
      : null,
    sampleRate: fmt.sampleRate ?? null,
    bitsPerSample: fmt.bitsPerSample ?? null,
    numberOfChannels: fmt.numberOfChannels ?? null,
    bitrate: fmt.bitrate ?? null,
    title: common.title ?? null,
    artist: common.artist ?? null,
    album: common.album ?? null,
    engine: 'music-metadata',
  };
}

function classifyHighLevelKind(mime, ext) {
  const m = String(mime || '').toLowerCase();
  const e = String(ext || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || ['.txt', '.md', '.markdown', '.csv', '.json'].includes(e)) return 'text';
  if (m === 'application/markdown' || m === 'application/json') return 'text';
  return 'other';
}

function looksBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 512));
  let zeroCount = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) zeroCount += 1;
  }
  return zeroCount > 0;
}

export function splitTextSentences(text) {
  const raw = String(text || '').trim();
  if (!raw) return { sentences: [], count: 0, nodes: [], engine: 'sentence-splitter' };
  const astNodes = splitSentenceNodes(raw);
  const sentences = [];
  const nodes = [];
  for (const node of astNodes) {
    if (node && node.type === 'Sentence') {
      const s = String(node.raw || '').trim();
      if (!s) continue;
      sentences.push(s);
      nodes.push({ raw: s, range: Array.isArray(node.range) ? [...node.range] : null });
    }
  }
  return {
    sentences,
    count: sentences.length,
    nodes,
    engine: 'sentence-splitter',
  };
}

export function analyzeNaturalText(text, candidatePairs = []) {
  const raw = String(text || '');
  const tokens = naturalWordTokenizer.tokenize(raw) || [];
  const stems = uniqueStrings(tokens.map((t) => porterStemmer.stem(t.toLowerCase())));
  const distances = (Array.isArray(candidatePairs) ? candidatePairs : []).map(([a, b]) => ({
    a: String(a ?? ''),
    b: String(b ?? ''),
    jaroWinkler: Number(naturalDistance.JaroWinklerDistance(String(a ?? ''), String(b ?? '')).toFixed(4)),
  }));
  return {
    tokens,
    stems,
    distances,
    engine: 'natural',
  };
}

export function extractWinkEntities(text) {
  const raw = String(text || '').trim();
  if (!raw) return { entities: [], properNouns: [], posTags: [], engine: 'wink-nlp' };
  const doc = winkEngine.readDoc(raw);
  const entities = (doc.entities().out(winkIts.detail) || []).map((e) => ({
    value: String(e.value || ''),
    type: String(e.type || ''),
  }));
  const tokVals = doc.tokens().out(winkIts.value) || [];
  const tokPos = doc.tokens().out(winkIts.pos) || [];
  const posTags = tokVals.map((value, idx) => ({ value, pos: tokPos[idx] || 'X' }));
  const properNouns = uniqueStrings(
    posTags
      .filter((t) => t.pos === 'PROPN' && /^[A-Za-z][A-Za-z'-]{1,}$/.test(t.value))
      .map((t) => t.value),
  );
  return { entities, properNouns, posTags, engine: 'wink-nlp' };
}

function segmentChineseTokens(text) {
  const out = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('zh', { granularity: 'word' });
    for (const part of seg.segment(String(text || ''))) {
      if (part.isWordLike) out.push(part.segment);
    }
    return out;
  }
  return String(text || '').match(/[\u4e00-\u9fff]+|[A-Za-z0-9]+/g) || [];
}

function collectKnownSubjects(state) {
  const subjects = [];
  const actors = isPlain(state?.actors) ? state.actors : {};
  for (const [id, card] of Object.entries(actors)) {
    if (!isPlain(card)) continue;
    subjects.push({ kind: 'actor', id, name: toStr(card.name, 80) || id });
  }
  const scenes = isPlain(state?.scenes) ? state.scenes : {};
  for (const [id, card] of Object.entries(scenes)) {
    if (!isPlain(card)) continue;
    subjects.push({ kind: 'scene', id, name: toStr(card.name, 80) || id });
  }
  return subjects.sort((a, b) => a.id.localeCompare(b.id));
}

// Extract candidate subject names from explicit metadata or text patterns.
// Never silently creates actors; returns { knownSubjects, pendingClaimCandidates }.
export function extractSubjectMentions(text, knownSubjects = [], opts = {}) {
  const raw = String(text || '');
  const hay = raw.toLowerCase();
  const knownHits = [];
  const knownNames = new Set();
  for (const s of knownSubjects) {
    const name = toStr(s.name, 80);
    const id = toStr(s.id, 96);
    if (name) knownNames.add(name.toLowerCase());
    if (id) knownNames.add(id.toLowerCase());
    const nLow = name.toLowerCase();
    const idLow = id.toLowerCase();
    if ((name && hay.includes(nLow)) || (id && id.length >= 2 && hay.includes(idLow))) {
      knownHits.push({ kind: s.kind, id: s.id, name: s.name || s.id });
    }
  }
  const candidateNames = [];
  for (const hint of [opts.subjectName, opts.author]) {
    const h = toStr(hint, 64);
    if (h) candidateNames.push({ name: h, reason: 'explicit_meta_unregistered' });
  }
  const labelRe = /(?:主体|角色|人物|登场|出场|主角|作者)[：:]\s*([^\s，。！？；、,.;:!?\r\n]{1,24})/g;
  for (const m of raw.matchAll(labelRe)) {
    if (m[1]) candidateNames.push({ name: m[1].trim(), reason: 'text_label_unregistered' });
  }
  const atRe = /@([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_-]{1,20})/g;
  for (const m of raw.matchAll(atRe)) {
    if (m[1]) candidateNames.push({ name: m[1].trim(), reason: 'at_mention_unregistered' });
  }
  const quoteRe = /「([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9·]{1,12})」/g;
  for (const m of raw.matchAll(quoteRe)) {
    const tok = m[1].trim();
    if (tok && !STOP_WORDS.has(tok)) candidateNames.push({ name: tok, reason: 'quoted_name_unregistered' });
  }
  if (candidateNames.length === 0 && knownHits.length === 0) {
    const winkInfo = extractWinkEntities(raw);
    for (const pn of winkInfo.properNouns) {
      if (!STOP_WORDS.has(pn)) candidateNames.push({ name: pn, reason: 'wink_propn_unregistered' });
      if (candidateNames.length >= 3) break;
    }
    if (candidateNames.length === 0) {
      const segs = segmentChineseTokens(raw);
      for (const s of segs) {
        if (s.length >= 2 && s.length <= 6 && /^[\u4e00-\u9fff]+$/.test(s) && !STOP_WORDS.has(s)) {
          candidateNames.push({ name: s, reason: 'segmented_unregistered_subject' });
          if (candidateNames.length >= 3) break;
        }
      }
    }
  }
  const fuzzyMatches = [];
  for (const cand of candidateNames) {
    for (const s of knownSubjects) {
      const target = toStr(s.name, 80);
      if (!target || cand.name.toLowerCase() === target.toLowerCase()) continue;
      const score = naturalDistance.JaroWinklerDistance(cand.name.toLowerCase(), target.toLowerCase());
      if (score >= 0.85) {
        fuzzyMatches.push({
          candidate: cand.name,
          subjectId: s.id,
          subjectName: target,
          score: Number(score.toFixed(4)),
          engine: 'natural:JaroWinklerDistance',
        });
      }
    }
  }
  const pendingClaimCandidates = [];
  const seen = new Set();
  for (const cand of candidateNames) {
    const low = cand.name.toLowerCase();
    if (!low || knownNames.has(low) || STOP_WORDS.has(cand.name) || seen.has(low)) continue;
    seen.add(low);
    pendingClaimCandidates.push({
      name: cand.name,
      reason: cand.reason,
      pending_claim: true,
      status: '待认领',
    });
  }
  return { knownSubjects: knownHits, pendingClaimCandidates, fuzzyMatches };
}

function tokenizeForSearch(text) {
  const raw = String(text || '').toLowerCase();
  const sents = splitTextSentences(raw).sentences;
  const segments = sents.length > 0 ? sents : [raw];
  const natTokens = [];
  const zhTokens = [];
  const parts = [];
  for (const segText of segments) {
    for (const tok of naturalWordTokenizer.tokenize(segText) || []) {
      const low = tok.toLowerCase();
      natTokens.push(low);
      if (/^[a-z]+$/.test(low) && low.length >= 3) {
        natTokens.push(porterStemmer.stem(low));
      }
    }
    for (const tok of segmentChineseTokens(segText)) zhTokens.push(tok.toLowerCase());
    for (const p of segText.split(/[\s_.\-/\\，。！？；：、]+/)) {
      if (p) parts.push(p);
    }
  }
  // Emit 2-char CJK bigrams so compound words like "吹奏夜曲" match queries like "夜曲".
  const bigrams = [];
  for (const tok of zhTokens) {
    if (tok.length > 2 && /^[\u4e00-\u9fff]+$/.test(tok)) {
      for (let i = 0; i <= tok.length - 2; i += 1) {
        bigrams.push(tok.slice(i, i + 2));
      }
    }
  }
  return uniqueStrings([...zhTokens, ...natTokens, ...parts, ...bigrams]);
}

function buildSearchIndex(entries) {
  const ms = new MiniSearch({
    fields: ['title', 'excerpt', 'sentencesText', 'filename', 'subjectName', 'pendingName', 'tagsText'],
    storeFields: ['entryId', 'title', 'layer', 'usage', 'pending_claim'],
    tokenize: tokenizeForSearch,
  });
  const docs = (Array.isArray(entries) ? entries : []).map((e) => ({
    id: e.entryId,
    entryId: e.entryId,
    title: e.title || e.filename || e.entryId,
    excerpt: e.excerpt || '',
    sentencesText: Array.isArray(e.sentences) ? e.sentences.join(' ') : '',
    filename: e.filename || '',
    subjectName: e.subject?.name || '',
    pendingName: e.pendingClaim?.name || '',
    tagsText: Array.isArray(e.tags) ? e.tags.join(' ') : '',
    layer: e.layer || 'asset',
    usage: e.usage || 'default',
    pending_claim: Boolean(e.pending_claim),
  }));
  if (docs.length > 0) ms.addAll(docs);
  return ms;
}

export function searchImportedEntries(state, queryText = '', opts = {}) {
  const listed = listImportedEntries(state, opts);
  const q = toStr(queryText, 200);
  if (!q) return { ok: true, query: '', engine: 'minisearch', hits: listed.entries };
  const ms = buildSearchIndex(listed.entries);
  const byId = new Map(listed.entries.map((e) => [e.entryId, e]));
  const rawHits = ms.search(q, { prefix: true, fuzzy: 0.2 });
  const hits = rawHits
    .map((h) => ({ ...byId.get(h.id), score: Number(h.score.toFixed(4)) }))
    .filter((h) => Boolean(h.entryId));
  return { ok: true, query: q, engine: 'minisearch', hits };
}

// Step 1: Analyze raw bytes using real vendored libraries.
export async function analyzeImportBytes(bytes, {
  filename = 'untitled.bin',
  description = '',
  author = '',
  time = undefined,
  declaredMime = '',
} = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buf.length) {
    return { ok: false, code: IMPORT_ERROR_CODES.EMPTY_PAYLOAD };
  }
  const safeName = baseNameOnly(filename);
  const ext = extNameOnly(safeName);
  const magic = await inspectMagicType(buf);
  let mime = magic?.mime || toStr(declaredMime, 80).toLowerCase();
  if (!mime) {
    if (ext === '.md' || ext === '.markdown') mime = 'text/markdown';
    else if (ext === '.csv') mime = 'text/csv';
    else if (ext === '.json') mime = 'application/json';
    else if (ext === '.txt' || !looksBinary(buf)) mime = 'text/plain';
    else mime = 'application/octet-stream';
  }
  const kind = classifyHighLevelKind(mime, ext);
  const result = {
    ok: true,
    filename: safeName,
    ext,
    sizeBytes: buf.length,
    sourceSha256: sha256Hex(buf),
    contentKey: computeContentKey(buf),
    magic,
    mime,
    kind,
    description: toStr(description, 400),
    author: toStr(author, 80),
    time,
    textInfo: null,
    markdownInfo: null,
    imageInfo: null,
    audioInfo: null,
    sentences: [],
    sentenceCount: 0,
    nlpInfo: null,
    excerpt: '',
    title: safeName.replace(/\.[^.]+$/, '') || safeName,
    degradedReasons: [],
  };

  if (kind === 'text') {
    const decoded = decodeTextBytes(buf);
    result.textInfo = {
      encoding: decoded.encoding,
      usedEncoding: decoded.usedEncoding,
      fallback: decoded.fallback,
      confidence: decoded.confidence,
      charCount: decoded.text.length,
      lineCount: decoded.text.split(LINE_SPLIT).length,
      engine: 'chardet+iconv-lite',
    };
    const isMd = ext === '.md' || ext === '.markdown' || mime === 'text/markdown';
    let plainForNlp = '';
    if (isMd) {
      const md = renderMarkdownFacts(decoded.text);
      result.markdownInfo = md;
      plainForNlp = md.plainText;
      result.excerpt = md.plainText.slice(0, 240);
      if (md.headings[0]) result.title = md.headings[0].slice(0, 80);
    } else {
      const plain = decoded.text.replace(/\s+/g, ' ').trim();
      plainForNlp = plain;
      result.excerpt = plain.slice(0, 240);
      const firstLine = decoded.text.split(LINE_SPLIT).map((l) => l.trim()).find(Boolean);
      if (firstLine && firstLine.length <= 48 && !safeName.includes('untitled')) {
        result.title = firstLine.slice(0, 48);
      }
    }
    const sentRes = splitTextSentences(plainForNlp);
    const natRes = analyzeNaturalText(plainForNlp);
    const winkRes = extractWinkEntities(plainForNlp);
    result.sentences = sentRes.sentences;
    result.sentenceCount = sentRes.count;
    result.nlpInfo = {
      sentenceEngine: sentRes.engine,
      sentenceCount: sentRes.count,
      tokenCount: natRes.tokens.length,
      stems: natRes.stems.slice(0, 32),
      naturalEngine: natRes.engine,
      entities: winkRes.entities,
      properNouns: winkRes.properNouns,
      winkEngine: winkRes.engine,
      zhFallbackEngine: 'Intl.Segmenter',
    };
    result.decodedText = decoded.text;
  } else if (kind === 'image') {
    try {
      result.imageInfo = inspectImageFacts(buf);
    } catch (err) {
      result.degradedReasons.push(`image_size_failed:${err instanceof Error ? err.message : String(err)}`);
    }
    result.excerpt = toStr(description, 240) || `${safeName} (${mime})`;
  } else if (kind === 'audio') {
    try {
      result.audioInfo = await inspectAudioFacts(buf, mime);
      if (result.audioInfo.title) result.title = String(result.audioInfo.title).slice(0, 80);
    } catch (err) {
      result.degradedReasons.push(`audio_metadata_failed:${err instanceof Error ? err.message : String(err)}`);
    }
    result.excerpt = toStr(description, 240) || `${safeName} (${mime})`;
  } else {
    result.excerpt = toStr(description, 240) || `${safeName} (${mime})`;
    result.degradedReasons.push('unsupported_binary_kind');
  }
  return result;
}

// Step 2: Plan import without mutating input state.
export function planOneClickImport(state, analyzed, opts = {}) {
  if (!analyzed || analyzed.ok !== true) {
    return { ok: false, code: analyzed?.code || IMPORT_ERROR_CODES.INVALID_INPUT };
  }
  const knownSubjects = Array.isArray(opts.subjects) ? opts.subjects : collectKnownSubjects(state);
  const fullText = [analyzed.filename, analyzed.description, analyzed.author, analyzed.decodedText || '', analyzed.excerpt]
    .filter(Boolean)
    .join(' ');
  const mentions = extractSubjectMentions(fullText, knownSubjects, {
    subjectName: opts.subjectName,
    author: analyzed.author,
  });
  const entryId = validId(opts.entryId) ? opts.entryId : stableImportEntryId(analyzed.sourceSha256, analyzed.filename);
  const tags = uniqueStrings([
    ...(Array.isArray(opts.tags) ? opts.tags : []),
    analyzed.kind,
    ...(analyzed.magic?.ext ? [`ext:${analyzed.magic.ext}`] : []),
    'imported',
  ]);
  const url = opts.derivedUrl || `/assets/imported/${entryId}.meta.json`;
  const asset = {
    assetId: entryId,
    filename: analyzed.filename,
    mime: analyzed.mime,
    sizeBytes: analyzed.sizeBytes,
    url,
    tags,
    ...(analyzed.decodedText ? { content: analyzed.decodedText } : {}),
    ...(analyzed.imageInfo ? { imgMeta: { width: analyzed.imageInfo.width, height: analyzed.imageInfo.height } } : {}),
  };
  const meta = {
    filename: analyzed.filename,
    mime: analyzed.mime,
    sizeBytes: analyzed.sizeBytes,
    tags,
    sha256: analyzed.sourceSha256,
    contentKey: analyzed.contentKey,
    excerpt: analyzed.excerpt,
  };
  const factsRes = readAssetFacts(asset, meta);
  const coordPreview = classifyAssetCoordinate(asset, meta, {
    subjects: knownSubjects,
    usage: opts.usage,
    layer: opts.layer,
    time: analyzed.time ?? opts.time,
    factsResult: factsRes,
  });
  if (coordPreview.ok === false) return coordPreview;

  const coordPlan = planAssetClassification(state, {
    subjects: knownSubjects,
    items: [{
      asset,
      meta,
      layer: opts.layer,
      usage: opts.usage,
      time: analyzed.time ?? opts.time,
    }],
  });
  if (!coordPlan.ok) return coordPlan;

  const rec = coordPlan.plan.nextCoordinates[entryId];
  const hasPending = Boolean(rec?.pendingClaim) || mentions.pendingClaimCandidates.length > 0;
  const primaryPending = mentions.pendingClaimCandidates[0]
    || (rec?.pendingClaim ? { ...rec.pendingClaim, pending_claim: true } : null);
  if (!rec.subject && primaryPending) {
    rec.pendingClaim = {
      name: primaryPending.name,
      reason: primaryPending.reason,
      status: '待认领',
    };
    rec.needsReview = true;
  }

  const enriched = {
    ...rec,
    entryId,
    title: analyzed.title,
    excerpt: analyzed.excerpt,
    kind: analyzed.kind,
    sourceSha256: analyzed.sourceSha256,
    magic: analyzed.magic,
    textInfo: analyzed.textInfo,
    markdownInfo: analyzed.markdownInfo ? {
      headings: analyzed.markdownInfo.headings,
      tokenCount: analyzed.markdownInfo.tokenCount,
      plainText: analyzed.markdownInfo.plainText.slice(0, 400),
      html: analyzed.markdownInfo.html.slice(0, 1200),
      engine: analyzed.markdownInfo.engine,
    } : null,
    imageInfo: analyzed.imageInfo,
    audioInfo: analyzed.audioInfo,
    sentences: Array.isArray(analyzed.sentences) ? analyzed.sentences : [],
    sentenceCount: Number.isInteger(analyzed.sentenceCount) ? analyzed.sentenceCount : 0,
    nlpInfo: analyzed.nlpInfo || null,
    summary: Array.isArray(analyzed.sentences) && analyzed.sentences.length > 0
      ? analyzed.sentences[0].slice(0, 160)
      : analyzed.excerpt.slice(0, 160),
    pending_claim: !rec.subject && hasPending,
    pendingClaimCandidates: mentions.pendingClaimCandidates,
    fuzzySubjectMatches: Array.isArray(mentions.fuzzyMatches) ? mentions.fuzzyMatches : [],
    knownSubjects: mentions.knownSubjects,
    author: analyzed.author || null,
    description: analyzed.description || null,
    sourceRef: opts.sourceRef || analyzed.filename,
    derivedPath: opts.derivedPath || null,
    imported: true,
    tags,
  };
  coordPlan.plan.nextCoordinates[entryId] = enriched;

  return {
    ok: true,
    entryId,
    entry: enriched,
    planId: coordPlan.planId,
    plan: coordPlan.plan,
    knownSubjects: mentions.knownSubjects,
    pendingClaimCandidates: mentions.pendingClaimCandidates,
    pending_claim: enriched.pending_claim,
    actorCountBefore: Object.keys(isPlain(state?.actors) ? state.actors : {}).length,
  };
}

// Step 3: Apply planned import idempotently into unified_studio_state.assetCoordinates.
// NEVER silently creates any actor in state.actors.
export function applyOneClickImport(state, planEnvelope, { commandId = '' } = {}) {
  if (!planEnvelope || planEnvelope.ok !== true || !planEnvelope.plan) {
    return { ok: false, code: IMPORT_ERROR_CODES.INVALID_INPUT };
  }
  const cmdId = validId(commandId) ? commandId : `imp_${planEnvelope.entryId}_${planEnvelope.planId.slice(4, 12)}`;
  const applied = applyAssetClassification(state, planEnvelope, { commandId: cmdId });
  if (!applied.ok) return applied;
  if (applied.replayed) {
    const existing = state?.assetCoordinates?.[planEnvelope.entryId] || planEnvelope.entry;
    return {
      ok: true,
      replayed: true,
      state,
      entry: existing,
      receipt: applied.receipt,
      knownSubjects: planEnvelope.knownSubjects || [],
      pendingClaimCandidates: planEnvelope.pendingClaimCandidates || [],
    };
  }
  const prevCoords = isPlain(state?.assetCoordinates) ? state.assetCoordinates : {};
  const nextCoords = {
    ...prevCoords,
    ...applied.state.assetCoordinates,
  };
  for (const [k, v] of Object.entries(prevCoords)) {
    if (isPlain(v) && isPlain(nextCoords[k]) && v.imported === true) {
      nextCoords[k] = { ...v, ...nextCoords[k] };
    }
  }
  nextCoords[planEnvelope.entryId] = {
    ...applied.state.assetCoordinates[planEnvelope.entryId],
    ...planEnvelope.entry,
    schema: ASSET_CLASSIFIER_SCHEMA,
  };
  const nextState = {
    ...applied.state,
    studioRev: (Number.isInteger(state?.studioRev) ? state.studioRev : 0) + 1,
    assetCoordinates: nextCoords,
  };
  return {
    ok: true,
    replayed: false,
    state: nextState,
    entry: nextCoords[planEnvelope.entryId],
    receipt: applied.receipt,
    knownSubjects: planEnvelope.knownSubjects || [],
    pendingClaimCandidates: planEnvelope.pendingClaimCandidates || [],
  };
}

// Explicit user-confirmed subject creation & binding. Only path allowed to add an actor.
export function confirmPendingSubject(state, {
  entryId,
  subjectName,
  subjectId = '',
  commandId = '',
} = {}) {
  const name = toStr(subjectName, 80);
  if (!name) return { ok: false, code: IMPORT_ERROR_CODES.SUBJECT_NAME_REQUIRED };
  const coords = isPlain(state?.assetCoordinates) ? state.assetCoordinates : {};
  const existingEntry = entryId && Object.hasOwn(coords, entryId) ? coords[entryId] : null;
  if (entryId && !existingEntry) {
    return { ok: false, code: IMPORT_ERROR_CODES.INVALID_INPUT, reason: 'entry_not_found' };
  }
  const slug = validId(subjectId)
    ? subjectId
    : `actor_${sha256Hex(Buffer.from(name, 'utf8')).slice(0, 10)}`;
  const cmdId = validId(commandId) ? commandId : `confirm_${slug}_${entryId || 'standalone'}`;
  const receipts = isPlain(state?.assetCoordinateReceipts) ? state.assetCoordinateReceipts : {};
  if (receipts[cmdId]) {
    return {
      ok: true,
      replayed: true,
      state,
      subject: { kind: 'actor', id: slug, name },
      entry: existingEntry,
      receipt: receipts[cmdId],
    };
  }
  const actors = isPlain(state?.actors) ? { ...state.actors } : {};
  const created = !Object.hasOwn(actors, slug);
  if (created) {
    actors[slug] = {
      id: slug,
      name,
      origin: 'confirmed_import_claim',
      confirmedByCommandId: cmdId,
      memories: [],
    };
  }
  const nextCoords = { ...coords };
  let updatedEntry = null;
  if (existingEntry) {
    const remainingPending = (Array.isArray(existingEntry.pendingClaimCandidates)
      ? existingEntry.pendingClaimCandidates
      : []).filter((c) => c && c.name !== name);
    updatedEntry = {
      ...existingEntry,
      subject: { kind: 'actor', id: slug, name },
      pendingClaim: null,
      pending_claim: false,
      needsReview: false,
      pendingClaimCandidates: remainingPending,
      knownSubjects: uniqueStrings([
        ...(existingEntry.knownSubjects || []).map((s) => `${s.kind}:${s.id}:${s.name}`),
        `actor:${slug}:${name}`,
      ]).map((raw) => {
        const [kind, id, n] = raw.split(':');
        return { kind, id, name: n };
      }),
    };
    nextCoords[entryId] = updatedEntry;
  }
  const rev = (Number.isInteger(state?.studioRev) ? state.studioRev : 0) + 1;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId: cmdId,
    action: 'confirm_subject',
    providerId: IMPORT_PROVIDER_ID,
    targetVersion: rev,
    subjectId: slug,
    subjectName: name,
    createdActor: created,
    entryId: entryId || null,
    committed: true,
  };
  const nextState = {
    ...state,
    studioRev: rev,
    actors,
    assetCoordinates: nextCoords,
    assetCoordinateReceipts: { ...receipts, [cmdId]: receipt },
  };
  return {
    ok: true,
    replayed: false,
    state: nextState,
    subject: { kind: 'actor', id: slug, name },
    createdActor: created,
    entry: updatedEntry,
    receipt,
  };
}

// List inspectable imported entries from unified_studio_state.assetCoordinates.
export function listImportedEntries(state, { viewer = '', pendingOnly = false } = {}) {
  const coords = isPlain(state?.assetCoordinates) ? state.assetCoordinates : {};
  const entries = [];
  for (const [id, rec] of Object.entries(coords)) {
    if (!isPlain(rec)) continue;
    const isPending = Boolean(rec.pending_claim)
      || (isPlain(rec.pendingClaim) && rec.pendingClaim.status === '待认领');
    if (pendingOnly && !isPending) continue;
    entries.push({
      entryId: rec.entryId || id,
      assetId: rec.assetId || id,
      title: rec.title || rec.filename || id,
      excerpt: rec.excerpt || '',
      filename: rec.filename || '',
      kind: rec.kind || null,
      layer: rec.layer || 'asset',
      usage: rec.usage || 'default',
      time: rec.time || { slot: 'default', from: null, to: null },
      subject: rec.subject || null,
      pending_claim: isPending,
      pendingClaim: rec.pendingClaim || null,
      pendingClaimCandidates: Array.isArray(rec.pendingClaimCandidates) ? rec.pendingClaimCandidates : [],
      url: rec.url || '',
      sourceRef: rec.sourceRef || rec.filename || id,
      sourceSha256: rec.sourceSha256 || null,
      derivedPath: rec.derivedPath || null,
      magic: rec.magic || null,
      textInfo: rec.textInfo || null,
      imageInfo: rec.imageInfo || null,
      audioInfo: rec.audioInfo || null,
      sentences: Array.isArray(rec.sentences) ? rec.sentences : [],
      sentenceCount: Number.isInteger(rec.sentenceCount) ? rec.sentenceCount : 0,
      summary: rec.summary || '',
      nlpInfo: rec.nlpInfo || null,
      fuzzySubjectMatches: Array.isArray(rec.fuzzySubjectMatches) ? rec.fuzzySubjectMatches : [],
      tags: Array.isArray(rec.tags) ? rec.tags : [],
      inspectorRef: {
        source: 'asset_import_entry',
        subjectKind: 'asset_import_entry',
        subjectId: rec.entryId || id,
      },
      viewer: toStr(viewer, 64) || 'default',
    });
  }
  entries.sort((a, b) => a.entryId.localeCompare(b.entryId));
  return { ok: true, total: entries.length, entries };
}

export function listPendingClaimCandidates(state) {
  const coords = isPlain(state?.assetCoordinates) ? state.assetCoordinates : {};
  const candidates = [];
  for (const [id, rec] of Object.entries(coords)) {
    if (!isPlain(rec)) continue;
    const list = Array.isArray(rec.pendingClaimCandidates) ? rec.pendingClaimCandidates : [];
    for (const c of list) {
      if (!isPlain(c) || !c.name) continue;
      candidates.push({
        entryId: rec.entryId || id,
        name: c.name,
        reason: c.reason || 'unregistered_subject',
        pending_claim: true,
        status: '待认领',
      });
    }
    if (list.length === 0 && isPlain(rec.pendingClaim) && rec.pendingClaim.status === '待认领') {
      candidates.push({
        entryId: rec.entryId || id,
        name: rec.pendingClaim.name,
        reason: rec.pendingClaim.reason || 'no_subject_match',
        pending_claim: true,
        status: '待认领',
      });
    }
  }
  return { ok: true, total: candidates.length, candidates };
}
