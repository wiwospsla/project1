// test/r15-phase4-asset-import.test.mjs
// R15 Phase 4 verification: one-click import (TXT/MD/image/audio), source hash & mtime immutability,
// pending_claim subject protection (no silent actor creation), inspector openability,
// idempotent commandId receipts, path traversal guard, and anti-fake-integration checks for
// file-type, image-size, chardet, iconv-lite, marked, music-metadata, and MiniSearch.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IMPORT_ERROR_CODES,
  analyzeImportBytes,
  analyzeNaturalText,
  confirmPendingSubject,
  decodeTextBytes,
  extractSubjectMentions,
  extractWinkEntities,
  inspectAudioFacts,
  inspectImageFacts,
  inspectMagicType,
  renderMarkdownFacts,
  searchImportedEntries,
  splitTextSentences,
} from '../src/core/asset_one_click_import.mjs';
import { runOneClickImport } from '../src/infrastructure/asset_import_io.mjs';
import { handleAssetImportRoute } from '../src/ui/routes/asset_import_routes.mjs';
import { resolveInspector, buildInspectorViewModel } from '../src/core/inspector_context.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import iconv from '../src/core/vendor/iconv-lite/dist/lib/index-node.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'p1-r15-p4-'));
  const assetsRoot = join(root, 'assets');
  const intakeRoot = join(root, 'intake');
  return {
    root,
    assetsRoot,
    intakeRoot,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeSolidPng(width, height) {
  // Pure JS minimal valid uncompressed PNG generator (RGBA 8-bit).
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height, 0x7f);
  for (let y = 0; y < height; y += 1) raw[y * (width * 3 + 1)] = 0;
  // Uncompressed zlib block (RFC 1951 stored block)
  const bLen = raw.length;
  const zlib = Buffer.alloc(2 + 5 + bLen + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01; // final stored block
  zlib.writeUInt16LE(bLen, 3);
  zlib.writeUInt16LE((~bLen) & 0xffff, 5);
  raw.copy(zlib, 7);
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i += 1) {
    s1 = (s1 + raw[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  zlib.writeUInt32BE(((s2 << 16) | s1) >>> 0, 7 + bLen);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', Buffer.alloc(0))]);
}

function makeWav({ sampleRate = 8000, channels = 1, bitsPerSample = 16, seconds = 1, title = '' } = {}) {
  const samples = Math.floor(sampleRate * seconds);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = samples * blockAlign;
  let listChunk = Buffer.alloc(0);
  if (title) {
    const titleBytes = Buffer.from(`${title}\0`, 'utf8');
    const pad = titleBytes.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    const inamPayload = Buffer.concat([titleBytes, pad]);
    const inamHdr = Buffer.alloc(8);
    inamHdr.write('INAM', 0);
    inamHdr.writeUInt32LE(titleBytes.length, 4);
    const infoBody = Buffer.concat([Buffer.from('INFO', 'ascii'), inamHdr, inamPayload]);
    const listHdr = Buffer.alloc(8);
    listHdr.write('LIST', 0);
    listHdr.writeUInt32LE(infoBody.length, 4);
    listChunk = Buffer.concat([listHdr, infoBody]);
  }
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize + listChunk.length, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * blockAlign, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  return listChunk.length ? Buffer.concat([wav, listChunk]) : wav;
}

function createMockKv(initialStudio) {
  const map = new Map();
  if (initialStudio) map.set('unified_studio_state', structuredClone(initialStudio));
  return {
    getKv: (key, fallback = null) => (map.has(key) ? structuredClone(map.get(key)) : fallback),
    setKv: (key, val) => { map.set(key, structuredClone(val)); },
    keys: () => [...map.keys()],
  };
}

function invokeRoute({ method, url, body = null, ctx }) {
  return new Promise((resolveDone) => {
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1' },
    };
    const res = {};
    const routeCtx = {
      ...ctx,
      readBody: async () => body,
      sendJson: (_r, status, payload) => {
        resolveDone({ status, body: payload });
      },
    };
    const parsed = new URL(url, 'http://127.0.0.1');
    handleAssetImportRoute({
      method,
      pathname: parsed.pathname,
      request: req,
      response: res,
      ctx: routeCtx,
    }).then((handled) => {
      if (!handled) resolveDone({ status: 404, body: { ok: false, unhandled: true } });
    });
  });
}

function baseState() {
  const st = createEmptyStudioState();
  st.actors = {
    actor_jean: { id: 'actor_jean', name: '琴', memories: [] },
  };
  return st;
}

test('R15 Phase 4 [1][2][3]: TXT one-click import, source immutability, pending_claim & inspector', async () => {
  const ws = makeTempWorkspace();
  try {
    const fsMod = await import('node:fs');
    fsMod.mkdirSync(ws.intakeRoot, { recursive: true });
    fsMod.mkdirSync(ws.assetsRoot, { recursive: true });
    const srcFile = join(ws.intakeRoot, 'wind_note.txt');
    const content = '主体：星月旅人\n黄昏时分在广场记录风花节信件。';
    writeFileSync(srcFile, content, 'utf8');
    const hashBefore = sha256(readFileSync(srcFile));
    const mtimeBefore = statSync(srcFile).mtimeMs;

    const kv = createMockKv(baseState());
    const ctx = {
      getKv: kv.getKv,
      setKv: kv.setKv,
      transaction: (fn) => fn(),
      assetRoot: ws.assetsRoot,
      importAllowedRoots: [ws.intakeRoot, ws.assetsRoot],
    };

    const imported = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import',
      body: { path: srcFile, commandId: 'cmd_import_txt_1' },
      ctx,
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.ok, true);
    assert.equal(imported.body.replayed, false);

    // (1) Entry generated and readable via GET /api/assets/import/entries + inspector.
    const entry = imported.body.entry;
    assert.ok(entry.entryId.startsWith('imp_'));
    assert.ok(entry.title);
    assert.equal(entry.layer, 'memory');
    assert.equal(entry.usage, 'memory');
    assert.equal(entry.time.slot, 'dusk');

    const listed = await invokeRoute({
      method: 'GET',
      url: '/api/assets/import/entries?viewer=author',
      ctx,
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.entries[0].entryId, entry.entryId);

    // Inspector can open the imported entry via resolveInspector.
    const savedState = kv.getKv('unified_studio_state');
    const insp = resolveInspector({
      source: 'asset_import_entry',
      subjectKind: 'asset_import_entry',
      subjectId: entry.entryId,
      state: savedState,
    });
    assert.equal(insp.ok, true);
    assert.equal(insp.open, true);
    assert.equal(insp.entry.entryId, entry.entryId);
    assert.equal(insp.entry.pending_claim, true);
    const vm = buildInspectorViewModel(insp);
    assert.equal(vm.open, true);
    assert.ok(vm.title.includes('星月旅人'));

    // (2) Original file sha256 & mtime strictly unchanged; derived file written at new path.
    const hashAfter = sha256(readFileSync(srcFile));
    const mtimeAfter = statSync(srcFile).mtimeMs;
    assert.equal(hashAfter, hashBefore);
    assert.equal(mtimeAfter, mtimeBefore);
    assert.equal(imported.body.sourceSha256Before, hashBefore);
    assert.equal(imported.body.sourceSha256After, hashBefore);
    assert.ok(imported.body.derivedPath && imported.body.derivedPath !== srcFile);
    assert.equal(existsSync(imported.body.derivedPath), true);

    // (3) Fabricated subject marked pending_claim: true / "待认领", NO silent actor creation.
    assert.equal(imported.body.pending_claim, true);
    assert.equal(imported.body.actorCountBefore, 1);
    assert.equal(imported.body.actorCountAfter, 1);
    assert.equal(Object.keys(savedState.actors).length, 1);
    assert.ok(imported.body.pendingClaimCandidates.some((c) => c.name === '星月旅人' && c.pending_claim === true && c.status === '待认领'));

    const pendingRes = await invokeRoute({
      method: 'GET',
      url: '/api/assets/import/pending',
      ctx,
    });
    assert.equal(pendingRes.status, 200);
    assert.ok(pendingRes.body.candidates.some((c) => c.name === '星月旅人' && c.status === '待认领'));

    // No new KV key introduced; coordinates live inside unified_studio_state.assetCoordinates.
    assert.deepEqual(kv.keys(), ['unified_studio_state']);
    assert.ok(savedState.assetCoordinates[entry.entryId]);

    // Explicit confirm creates actor with receipt and clears pending_claim.
    const confirmed = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import/confirm-subject',
      body: { entryId: entry.entryId, subjectName: '星月旅人', commandId: 'cmd_confirm_star_1' },
      ctx,
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.createdActor, true);
    assert.equal(confirmed.body.receipt.action, 'confirm_subject');
    assert.equal(confirmed.body.receipt.commandId, 'cmd_confirm_star_1');
    const afterConfirm = kv.getKv('unified_studio_state');
    assert.equal(Object.keys(afterConfirm.actors).length, 2);
    assert.equal(afterConfirm.assetCoordinates[entry.entryId].pending_claim, false);
  } finally {
    ws.cleanup();
  }
});

test('R15 Phase 4 [4]: anti-fake-integration checks for every vendored library', async () => {
  // 1. file-type: swap magic headers (PNG vs PDF) -> ext/mime change regardless of filename.
  const pngBuf = makeSolidPng(2, 2);
  const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'ascii');
  const ftPng = await inspectMagicType(pngBuf);
  const ftPdf = await inspectMagicType(pdfBuf);
  assert.equal(ftPng.ext, 'png');
  assert.equal(ftPng.mime, 'image/png');
  assert.equal(ftPdf.ext, 'pdf');
  assert.equal(ftPdf.mime, 'application/pdf');
  assert.notEqual(ftPng.mime, ftPdf.mime);

  // 2. image-size: 2x2 PNG vs 4x3 PNG -> dimensions change.
  const img2x2 = inspectImageFacts(makeSolidPng(2, 2));
  const img4x3 = inspectImageFacts(makeSolidPng(4, 3));
  assert.equal(img2x2.width, 2);
  assert.equal(img2x2.height, 2);
  assert.equal(img4x3.width, 4);
  assert.equal(img4x3.height, 3);
  assert.equal(img2x2.type, 'png');

  // 3. chardet + iconv-lite: UTF-8 Chinese vs GBK Chinese -> different detected encoding & valid decode.
  const phrase = '风花节蒙德广场骑士团琴的信件内容与记忆档案记录';
  const utf8Buf = Buffer.from(phrase, 'utf8');
  const gbkBuf = iconv.encode(phrase, 'gbk');
  const decUtf8 = decodeTextBytes(utf8Buf);
  const decGbk = decodeTextBytes(gbkBuf);
  assert.notEqual(decUtf8.encoding, decGbk.encoding);
  assert.equal(decUtf8.text, phrase);
  assert.equal(decGbk.text, phrase);

  // 4. marked: change markdown input -> HTML & plainText output change.
  const md1 = renderMarkdownFacts('# 晨光序曲\n\n第一段 **重要** 内容');
  const md2 = renderMarkdownFacts('## 夜幕低语\n\n- 线索甲\n- 线索乙');
  assert.match(md1.html, /<h1>晨光序曲<\/h1>/);
  assert.match(md2.html, /<h2>夜幕低语<\/h2>/);
  assert.notEqual(md1.plainText, md2.plainText);
  assert.deepEqual(md1.headings, ['晨光序曲']);
  assert.deepEqual(md2.headings, ['夜幕低语']);

  // 5. music-metadata: swap WAV parameters & RIFF INFO title -> duration/sampleRate/title change.
  const wavA = makeWav({ sampleRate: 8000, channels: 1, bitsPerSample: 16, seconds: 1, title: 'DawnTheme' });
  const wavB = makeWav({ sampleRate: 16000, channels: 2, bitsPerSample: 16, seconds: 2, title: 'NightWaltz' });
  const metaA = await inspectAudioFacts(wavA, 'audio/wav');
  const metaB = await inspectAudioFacts(wavB, 'audio/wav');
  assert.equal(metaA.container, 'WAVE');
  assert.equal(metaA.duration, 1);
  assert.equal(metaA.sampleRate, 8000);
  assert.equal(metaA.numberOfChannels, 1);
  assert.equal(metaA.title, 'DawnTheme');
  assert.equal(metaB.duration, 2);
  assert.equal(metaB.sampleRate, 16000);
  assert.equal(metaB.numberOfChannels, 2);
  assert.equal(metaB.title, 'NightWaltz');

  // End-to-end analyzeImportBytes uses real magic bytes even with misleading extension.
  const disguised = await analyzeImportBytes(pngBuf, { filename: 'fake.txt' });
  assert.equal(disguised.mime, 'image/png');
  assert.equal(disguised.kind, 'image');
  assert.equal(disguised.imageInfo.width, 2);
  assert.equal(disguised.imageInfo.height, 2);

  // 6. MiniSearch: search hits change when query changes.
  let st = baseState();
  const r1 = await runOneClickImport(st, { text: '琴在清晨教堂整理骑士团日记', filename: 'diary_a.txt', commandId: 'ms_1' });
  st = r1.state;
  const r2 = await runOneClickImport(st, { text: '星月旅人在深夜广场吹奏夜曲', filename: 'diary_b.txt', commandId: 'ms_2' });
  st = r2.state;
  const hitA = searchImportedEntries(st, '教堂');
  const hitB = searchImportedEntries(st, '夜曲');
  assert.equal(hitA.engine, 'minisearch');
  assert.equal(hitA.hits[0].entryId, r1.entry.entryId);
  assert.equal(hitB.hits[0].entryId, r2.entry.entryId);
  assert.notEqual(hitA.hits[0].entryId, hitB.hits[0].entryId);
});

test('R15 Phase 4 [5][6]: idempotent commandId receipts & path traversal rejection', async () => {
  const ws = makeTempWorkspace();
  try {
    const fsMod = await import('node:fs');
    fsMod.mkdirSync(ws.intakeRoot, { recursive: true });
    fsMod.mkdirSync(ws.assetsRoot, { recursive: true });
    const srcFile = join(ws.intakeRoot, 'repeat.txt');
    writeFileSync(srcFile, '琴的重复导入测试信件', 'utf8');

    const kv = createMockKv(baseState());
    const ctx = {
      getKv: kv.getKv,
      setKv: kv.setKv,
      transaction: (fn) => fn(),
      assetRoot: ws.assetsRoot,
      importAllowedRoots: [ws.intakeRoot, ws.assetsRoot],
    };

    const first = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import',
      body: { path: srcFile, commandId: 'cmd_repeat_1' },
      ctx,
    });
    const second = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import',
      body: { path: srcFile, commandId: 'cmd_repeat_1' },
      ctx,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.replayed, false);
    assert.equal(second.status, 200);
    assert.equal(second.body.replayed, true);
    assert.equal(second.body.receipt.commandId, 'cmd_repeat_1');

    const listed = await invokeRoute({ method: 'GET', url: '/api/assets/import/entries', ctx });
    assert.equal(listed.body.total, 1);

    // Path traversal & out-of-root absolute path must be rejected with 403.
    const trav = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import',
      body: { path: '../../package.json' },
      ctx,
    });
    assert.equal(trav.status, 403);
    assert.equal(trav.body.code, IMPORT_ERROR_CODES.PATH_FORBIDDEN);

    const outsideAbs = await invokeRoute({
      method: 'POST',
      url: '/api/assets/import',
      body: { path: 'D:/project1_rp/package.json' },
      ctx,
    });
    assert.equal(outsideAbs.status, 403);
    assert.equal(outsideAbs.body.code, IMPORT_ERROR_CODES.PATH_FORBIDDEN);

    // Also verify confirmPendingSubject standalone idempotency.
    const st = kv.getKv('unified_studio_state');
    const c1 = confirmPendingSubject(st, { subjectName: '临时旅者', commandId: 'cmd_c_1' });
    const c2 = confirmPendingSubject(c1.state, { subjectName: '临时旅者', commandId: 'cmd_c_1' });
    assert.equal(c1.replayed, false);
    assert.equal(c2.replayed, true);
    assert.equal(Object.keys(c2.state.actors).length, 2);
  } finally {
    ws.cleanup();
  }
});

test('R15 Phase 4 NLP [Opus #25 #3]: anti-fake-integration for sentence-splitter, natural, wink-nlp', async () => {
  // 1. sentence-splitter: different texts produce different sentence counts/content & AST ranges.
  const s1 = splitTextSentences('琴在清晨教堂整理日记。');
  const s2 = splitTextSentences('琴在清晨教堂整理日记。星月旅人在深夜广场吹奏夜曲！你看见了吗？');
  assert.equal(s1.engine, 'sentence-splitter');
  assert.equal(s2.engine, 'sentence-splitter');
  assert.equal(s1.count, 1);
  assert.equal(s2.count, 3);
  assert.notDeepEqual(s1.sentences, s2.sentences);
  assert.ok(Array.isArray(s2.nodes[0].range) && s2.nodes[0].range.length === 2);

  // Verify analyzeImportBytes & imported entry persist sentences/summary/nlpInfo & feed search.
  const enDoc = 'Jean visited Mondstadt Cathedral. She organized ancient memories!';
  const analyzed = await analyzeImportBytes(Buffer.from(enDoc, 'utf8'), { filename: 'en_note.txt' });
  assert.equal(analyzed.sentenceCount, 2);
  assert.equal(analyzed.sentences.length, 2);
  assert.equal(analyzed.nlpInfo.sentenceEngine, 'sentence-splitter');
  assert.equal(analyzed.nlpInfo.naturalEngine, 'natural');
  assert.equal(analyzed.nlpInfo.winkEngine, 'wink-nlp');
  assert.equal(analyzed.nlpInfo.zhFallbackEngine, 'Intl.Segmenter');

  // 2. natural: WordTokenizer, PorterStemmer, and JaroWinklerDistance change outputs on input change.
  const natA = analyzeNaturalText('Jean organized ancient memories quickly', [['Jean', 'Jena']]);
  const natB = analyzeNaturalText('Albedo brewing potions silently', [['Jean', 'Albedo']]);
  assert.equal(natA.engine, 'natural');
  assert.notDeepEqual(natA.tokens, natB.tokens);
  assert.notDeepEqual(natA.stems, natB.stems);
  assert.ok(natA.stems.includes('memori'));
  assert.ok(natB.stems.includes('brew'));
  assert.ok(natA.distances[0].jaroWinkler > 0.85);
  assert.ok(natB.distances[0].jaroWinkler < 0.7);
  assert.notEqual(natA.distances[0].jaroWinkler, natB.distances[0].jaroWinkler);

  // Fuzzy subject matching in extractSubjectMentions uses natural JaroWinklerDistance.
  const fuzzyRes = extractSubjectMentions('主体：Jena', [{ kind: 'actor', id: 'actor_jean', name: 'Jean' }]);
  assert.ok(fuzzyRes.fuzzyMatches.some((m) => m.subjectId === 'actor_jean' && m.engine === 'natural:JaroWinklerDistance'));

  // Search matches stemmed English query via natural PorterStemmer inside MiniSearch tokenizer.
  let st = baseState();
  const impEn = await runOneClickImport(st, { text: enDoc, filename: 'en_mem.txt', commandId: 'nlp_en_1' });
  st = impEn.state;
  const impEn2 = await runOneClickImport(st, {
    text: 'Albedo crafted alchemy crystals in Dragonspine.',
    filename: 'en_alc.txt',
    commandId: 'nlp_en_2',
  });
  st = impEn2.state;
  assert.equal(impEn.entry.sentenceCount, 2);
  assert.ok(impEn.entry.summary.includes('Jean visited Mondstadt Cathedral.'));
  const stemHit = searchImportedEntries(st, 'memory');
  assert.equal(stemHit.hits[0].entryId, impEn.entry.entryId);
  const alcHit = searchImportedEntries(st, 'alchemy');
  assert.equal(alcHit.hits[0].entryId, impEn2.entry.entryId);

  // 3. wink-nlp: swapping English text changes extracted entities and PROPN tokens.
  const wkA = extractWinkEntities('Jean met Kaeya on Monday at 3pm.');
  const wkB = extractWinkEntities('Albedo mailed 200 mora to Barbara on January 5th, 2025.');
  assert.equal(wkA.engine, 'wink-nlp');
  assert.equal(wkB.engine, 'wink-nlp');
  assert.notDeepEqual(wkA.entities, wkB.entities);
  assert.notDeepEqual(wkA.properNouns, wkB.properNouns);
  assert.ok(wkA.properNouns.includes('Jean'));
  assert.ok(wkB.properNouns.includes('Albedo'));
  assert.ok(wkB.entities.some((e) => e.type === 'DATE'));
  assert.ok(wkA.entities.some((e) => e.type === 'TIME'));

  // wink-nlp assists unregistered English subject mention extraction without silent actor creation.
  const mentionEn = extractSubjectMentions('Diluc guarded Dawn Winery quietly.', []);
  assert.ok(mentionEn.pendingClaimCandidates.some((c) => c.name === 'Diluc' && c.reason === 'wink_propn_unregistered'));
});
