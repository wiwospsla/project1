// Unit tests for R12 Phase 3 step 2: video export plan/apply, receipts, container parsing.
// Strictly <= 140 columns per line; pure in-memory synthetic containers, no IO/network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard } from '../src/core/direction.mjs';
import { composeSceneData } from '../src/core/renderer_outputs.mjs';
import {
  VIDEO_EXPORT_RECEIPT_SCHEMA,
  applyVideoExport,
  parseVideoContainer,
  planVideoExport,
} from '../src/core/video_export.mjs';

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function u16be(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff, 0);
  return b;
}

function f64be(n) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(n, 0);
  return b;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32be(8 + body.length), Buffer.from(type, 'ascii'), body]);
}

function buildSyntheticMp4({ width, height, durationMs, fps, frameCount }) {
  const timescale = 1000;
  const ftyp = box('ftyp', Buffer.from('isom', 'ascii'), u32be(512), Buffer.from('isommp41', 'ascii'));
  const mvhdBody = Buffer.alloc(100);
  mvhdBody[0] = 0; // version 0
  mvhdBody.writeUInt32BE(timescale, 12);
  mvhdBody.writeUInt32BE(Math.round(durationMs), 16);
  const mvhd = box('mvhd', mvhdBody);

  const tkhdBody = Buffer.alloc(84);
  tkhdBody[0] = 0;
  tkhdBody.writeUInt32BE((width << 16) >>> 0, 76);
  tkhdBody.writeUInt32BE((height << 16) >>> 0, 80);
  const tkhd = box('tkhd', tkhdBody);

  const mdhdBody = Buffer.alloc(24);
  mdhdBody[0] = 0;
  mdhdBody.writeUInt32BE(timescale, 12);
  mdhdBody.writeUInt32BE(Math.round(durationMs), 16);
  const mdhd = box('mdhd', mdhdBody);

  const hdlrBody = Buffer.alloc(24);
  hdlrBody.write('vide', 8, 'ascii');
  const hdlr = box('hdlr', hdlrBody);

  const sampleDelta = Math.max(1, Math.round(timescale / fps));
  const stts = box('stts', u32be(0), u32be(1), u32be(frameCount), u32be(sampleDelta));
  const stbl = box('stbl', stts);
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const moov = box('moov', mvhd, trak);
  return Buffer.concat([ftyp, moov]);
}

function vintSize(n) {
  if (n < 0x7f) return Buffer.from([0x80 | n]);
  if (n < 0x3fff) return Buffer.from([0x40 | ((n >> 8) & 0x3f), n & 0xff]);
  return Buffer.from([0x20 | ((n >> 16) & 0x1f), (n >> 8) & 0xff, n & 0xff]);
}

function ebml(idBytes, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(idBytes), vintSize(body.length), body]);
}

function buildSyntheticWebm({ width, height, durationMs, fps, frameCount }) {
  const header = ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], Buffer.from('webm', 'ascii')));
  const info = ebml(
    [0x15, 0x49, 0xa9, 0x66],
    ebml([0x2a, 0xd7, 0xb1], u32be(1_000_000)),
    ebml([0x44, 0x89], f64be(durationMs)),
  );
  const defDurNs = Math.round(1_000_000_000 / fps);
  const video = ebml([0xe0], ebml([0xb0], u16be(width)), ebml([0xba], u16be(height)));
  const trackEntry = ebml(
    [0xae],
    ebml([0x83], Buffer.from([1])),
    ebml([0x23, 0xe3, 0x83], u32be(defDurNs)),
    video,
  );
  const tracks = ebml([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const blocks = [];
  for (let i = 0; i < frameCount; i += 1) {
    blocks.push(ebml([0xa3], Buffer.from([0x81, 0x00, i & 0xff, 0x80])));
  }
  const cluster = ebml([0x1f, 0x43, 0xb6, 0x75], ...blocks);
  const seg = ebml([0x18, 0x53, 0x80, 0x67], info, tracks, cluster);
  return Buffer.concat([header, seg]);
}

test('planVideoExport is read-only and accepts board or SceneData v2', () => {
  const board = makeBoard('安：你好。\n风起。', { style: 'film' });
  const state = { studioRev: 7, marker: { keep: true } };
  const snapshot = structuredClone(state);
  const res = planVideoExport(state, {
    board,
    container: 'mp4',
    fps: 24,
    width: 640,
    height: 368,
    title: '测试导出',
  });
  assert.equal(res.ok, true);
  assert.ok(res.planId.startsWith('vexp_'));
  assert.equal(res.plan.shotCount, board.shots.length);
  assert.equal(res.plan.width, 640);
  assert.equal(res.plan.height, 368);
  assert.equal(res.plan.fps, 24);
  assert.ok(res.plan.frameCount > 0);
  assert.deepEqual(state, snapshot);

  const sd = composeSceneData({
    manifest: { title: 'sd-film', style: 'film', shots: board.shots },
    studioRev: 7,
  });
  const resSd = planVideoExport(state, {
    sceneData: sd,
    container: 'webm',
    fps: 12,
    width: 320,
    height: 176,
  });
  assert.equal(resSd.ok, true);
  assert.equal(resSd.plan.container, 'webm');
  assert.equal(resSd.plan.width, 320);
  assert.equal(resSd.plan.height, 176);
  assert.deepEqual(state, snapshot);
});

test('planVideoExport rejects invalid fps, dimensions, container, and empty shots', () => {
  const board = makeBoard('安：测试。', { style: 'film' });
  assert.equal(planVideoExport({}, { board, container: 'avi' }).code, 'INVALID_CONTAINER');
  assert.equal(planVideoExport({}, { board, container: 'mp4', fps: 0 }).code, 'INVALID_VIDEO_EXPORT');
  assert.equal(planVideoExport({}, { board, container: 'mp4', fps: 121 }).code, 'INVALID_VIDEO_EXPORT');
  assert.equal(planVideoExport({}, { board, container: 'mp4', width: 641, height: 368 }).code, 'INVALID_VIDEO_EXPORT');
  assert.equal(planVideoExport({}, { board, container: 'mp4', width: 640, height: 360 }).code, 'INVALID_VIDEO_EXPORT');
  assert.equal(planVideoExport({}, { board, container: 'mp4', width: 640, height: 4000 }).code, 'INVALID_VIDEO_EXPORT');
  assert.equal(planVideoExport({}, { board: { style: 'film', shots: [] } }).code, 'INVALID_VIDEO_EXPORT');
});

test('parseVideoContainer parses minimal synthetic mp4/webm and rejects garbage', () => {
  const mp4 = buildSyntheticMp4({ width: 640, height: 368, durationMs: 2000, fps: 24, frameCount: 48 });
  const pm = parseVideoContainer(mp4);
  assert.equal(pm.ok, true);
  assert.equal(pm.container, 'mp4');
  assert.equal(pm.width, 640);
  assert.equal(pm.height, 368);
  assert.equal(pm.durationMs, 2000);
  assert.equal(pm.frameCount, 48);

  const webm = buildSyntheticWebm({ width: 640, height: 368, durationMs: 2000, fps: 24, frameCount: 48 });
  const pw = parseVideoContainer(webm);
  assert.equal(pw.ok, true);
  assert.equal(pw.container, 'webm');
  assert.equal(pw.width, 640);
  assert.equal(pw.height, 368);
  assert.equal(pw.durationMs, 2000);
  assert.equal(pw.frameCount, 48);

  const bad = parseVideoContainer(Buffer.from('not a real video file payload'));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_CONTAINER');
  assert.equal(parseVideoContainer(Buffer.alloc(0)).code, 'INVALID_CONTAINER');
});

test('applyVideoExport returns p1.backbone_receipt.v1, preserves studioRev, replays idempotently', () => {
  const board = makeBoard('安：测试。', { style: 'film' });
  const state = { studioRev: 12, videoExports: {} };
  const plan = planVideoExport(state, {
    board,
    container: 'mp4',
    fps: 24,
    width: 640,
    height: 368,
    title: 'unit',
  });
  assert.equal(plan.ok, true);
  const mp4 = buildSyntheticMp4({
    width: 640,
    height: 368,
    durationMs: plan.plan.durationMs,
    fps: 24,
    frameCount: plan.plan.frameCount,
  });

  const first = applyVideoExport(state, plan, mp4, { commandId: 'cmd-1' });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.state.studioRev, 12);
  assert.equal(first.receipt.schema, VIDEO_EXPORT_RECEIPT_SCHEMA);
  assert.equal(first.receipt.action, 'export_video');
  assert.equal(first.receipt.planId, plan.planId);
  assert.equal(first.receipt.commandId, 'cmd-1');
  assert.equal(first.receipt.artifact.kind, 'video');
  assert.equal(first.receipt.artifact.container, 'mp4');
  assert.equal(first.receipt.artifact.mime, 'video/mp4');
  assert.equal(first.receipt.artifact.bytes, mp4.byteLength);
  assert.equal(first.receipt.artifact.width, 640);
  assert.equal(first.receipt.artifact.height, 368);
  assert.equal(first.receipt.artifact.frameCount, plan.plan.frameCount);

  const replay = applyVideoExport(first.state, plan, Buffer.from('ignored'), { commandId: 'cmd-1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.state.studioRev, 12);
  assert.deepEqual(replay.receipt, first.receipt);
});

test('applyVideoExport returns RECEIPT_MISMATCH on duration/frame/dimension mismatch', () => {
  const board = makeBoard('安：测试。', { style: 'film' });
  const plan = planVideoExport({ studioRev: 3 }, {
    board,
    container: 'webm',
    fps: 24,
    width: 640,
    height: 368,
  });
  const wrongDur = buildSyntheticWebm({
    width: 640,
    height: 368,
    durationMs: plan.plan.durationMs + 1000,
    fps: 24,
    frameCount: plan.plan.frameCount + 24,
  });
  const r1 = applyVideoExport({ studioRev: 3 }, plan, wrongDur, { commandId: 'cmd-bad-dur' });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'RECEIPT_MISMATCH');
  assert.match(r1.message, /Duration mismatch/);

  const wrongDim = buildSyntheticWebm({
    width: 320,
    height: 176,
    durationMs: plan.plan.durationMs,
    fps: 24,
    frameCount: plan.plan.frameCount,
  });
  const r2 = applyVideoExport({ studioRev: 3 }, plan, wrongDim, { commandId: 'cmd-bad-dim' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'RECEIPT_MISMATCH');
  assert.match(r2.message, /Dimension mismatch/);
});
