// OpenTimelineIO JSON bidirectional interop for P1 SceneData (board/manifest).
// Pure zero-dependency ESM: no clock, no randomness, no IO, <= 140 cols, no bare newline split.
// Follows OTIO File Format Specification (Timeline.1 / Stack.1 / Track.1 / Clip.2 / TimeRange.1 / RationalTime.1).

export const OTIO_DEFAULT_FPS = 24;
export const OTIO_ERROR_INVALID = 'INVALID_OTIO';
export const OTIO_PLAN_SCHEMA = 'p1.otio_export_plan.v1';
export const OTIO_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const OTIO_MIME = 'application/json';
const SCENE_DATA_V2_SCHEMA = 'p1.scene_data.v2';
const MAX_FPS = 240;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const byteLen = (str) => new TextEncoder().encode(String(str ?? '')).byteLength;

function invalid(message, path = '$', extra = {}) {
  return { ok: false, code: OTIO_ERROR_INVALID, message, path, ...extra };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function fnv1aHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function validFps(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_FPS;
}

function roundSec(frames, fps) {
  return Math.round((frames / fps) * 1e6) / 1e6;
}

function isBoardLike(v) {
  return isPlain(v) && Array.isArray(v.shots);
}

function validId(id) {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 128;
}

function makeRationalTime(value, rate) {
  return { OTIO_SCHEMA: 'RationalTime.1', rate, value };
}

function sanitizeShotMeta(shot) {
  const out = {};
  for (const [k, v] of Object.entries(shot)) {
    if (v === undefined) continue;
    out[k] = clone(v);
  }
  return out;
}

function sanitizeBoardMeta(board) {
  const meta = {};
  for (const [k, v] of Object.entries(board)) {
    if (k === 'shots' || v === undefined) continue;
    meta[k] = clone(v);
  }
  return meta;
}

/**
 * Normalize either a raw board or a composeSceneData({ schema:'p1.scene_data.v2', manifest, studioRev }) payload.
 * Never throws; returns { ok:true, board, studioRev } or { ok:false, code:'INVALID_OTIO', message, path }.
 */
export function normalizeSceneBoard(sceneData) {
  if (!isPlain(sceneData)) {
    return invalid('场景数据必须是 JSON 对象', '$');
  }
  if (sceneData.schema === SCENE_DATA_V2_SCHEMA) {
    if (!isPlain(sceneData.manifest)) {
      return invalid('p1.scene_data.v2 缺少有效的 manifest 对象', '$.manifest');
    }
    if (!isBoardLike(sceneData.manifest)) {
      return invalid('manifest 缺少 shots 数组', '$.manifest.shots');
    }
    const studioRev = Number.isInteger(sceneData.studioRev) ? sceneData.studioRev : 0;
    return { ok: true, board: clone(sceneData.manifest), studioRev };
  }
  if (isBoardLike(sceneData)) {
    const studioRev = Number.isInteger(sceneData.studioRev) ? sceneData.studioRev : undefined;
    return { ok: true, board: clone(sceneData), studioRev };
  }
  if (isPlain(sceneData.manifest) && isBoardLike(sceneData.manifest)) {
    const studioRev = Number.isInteger(sceneData.studioRev) ? sceneData.studioRev : 0;
    return { ok: true, board: clone(sceneData.manifest), studioRev };
  }
  return invalid('无法识别的 SceneData：需要 board 或包含 manifest.shots 的场景对象', '$');
}

/**
 * Convert a P1 board into OpenTimelineIO JSON (Timeline.1 / Stack.1 / Track.1 / Clip.2).
 * Durations are quantized to integer frames: frames = Math.round(duration * fps).
 */
export function boardToOtio(board, opts = {}) {
  const normalized = normalizeSceneBoard(board);
  if (!normalized.ok) return normalized;
  const srcBoard = normalized.board;
  const fps = opts?.fps === undefined ? OTIO_DEFAULT_FPS : opts.fps;
  if (!validFps(fps)) {
    return invalid(`无效的帧率 fps：${String(fps)}（需为 0 < fps <= ${MAX_FPS} 的有限数值）`, '$.fps');
  }
  if (srcBoard.shots.length === 0) {
    // Empty board is allowed and produces an empty Video track.
  }
  const boardMeta = sanitizeBoardMeta(srcBoard);
  const name = isNonEmptyStr(opts?.name)
    ? opts.name.trim()
    : (isNonEmptyStr(srcBoard.title) ? srcBoard.title.trim() : 'p1-board');

  let cursorFrames = 0;
  const clips = [];
  for (let i = 0; i < srcBoard.shots.length; i += 1) {
    const shot = srcBoard.shots[i];
    const shotPath = `$.shots[${i}]`;
    if (!isPlain(shot)) {
      return invalid(`第 ${i} 个镜头必须是对象`, shotPath);
    }
    const durSec = Number(shot.duration);
    if (!Number.isFinite(durSec) || durSec <= 0) {
      return invalid(`镜头 ${shot.id || i} 的 duration 必须是大于 0 的有限秒数`, `${shotPath}.duration`);
    }
    const frames = Math.round(durSec * fps);
    if (!Number.isSafeInteger(frames) || frames <= 0) {
      return invalid(`镜头 ${shot.id || i} 换算为整数帧后无效（${durSec}s * ${fps}fps）`, `${shotPath}.duration`);
    }
    const clipName = isNonEmptyStr(shot.id) ? shot.id.trim() : `shot-${i + 1}`;
    const p1Shot = sanitizeShotMeta(shot);
    clips.push({
      OTIO_SCHEMA: 'Clip.2',
      name: clipName,
      source_range: {
        OTIO_SCHEMA: 'TimeRange.1',
        start_time: makeRationalTime(cursorFrames, fps),
        duration: makeRationalTime(frames, fps),
      },
      media_reference: { OTIO_SCHEMA: 'MissingReference.1' },
      metadata: {
        p1: {
          ...p1Shot,
          durationFrames: frames,
        },
      },
    });
    cursorFrames += frames;
  }

  return {
    OTIO_SCHEMA: 'Timeline.1',
    name,
    global_start_time: makeRationalTime(0, fps),
    metadata: {
      p1: {
        board: boardMeta,
        fps,
        shotCount: clips.length,
        frameCount: cursorFrames,
        totalDuration: roundSec(cursorFrames, fps),
      },
    },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      children: [
        {
          OTIO_SCHEMA: 'Track.1',
          name: 'V1',
          kind: 'Video',
          children: clips,
        },
      ],
    },
  };
}

function validateRationalTime(rt, path, { requirePositive = false, requireNonNegative = false } = {}) {
  if (!isPlain(rt)) return invalid('RationalTime 必须是对象', path);
  if (rt.OTIO_SCHEMA !== 'RationalTime.1') {
    return invalid(`OTIO_SCHEMA 必须是 RationalTime.1，实际为 ${String(rt.OTIO_SCHEMA)}`, `${path}.OTIO_SCHEMA`);
  }
  if (typeof rt.rate !== 'number' || !Number.isFinite(rt.rate) || rt.rate <= 0) {
    return invalid(`RationalTime.rate 必须是大于 0 的有限数值，实际为 ${String(rt.rate)}`, `${path}.rate`);
  }
  if (typeof rt.value !== 'number' || !Number.isFinite(rt.value)) {
    return invalid(`RationalTime.value 必须是有限数值，实际为 ${String(rt.value)}`, `${path}.value`);
  }
  if (requirePositive && rt.value <= 0) {
    return invalid(`RationalTime.value 必须大于 0，实际为 ${String(rt.value)}`, `${path}.value`);
  }
  if (requireNonNegative && rt.value < 0) {
    return invalid(`RationalTime.value 不能为负数，实际为 ${String(rt.value)}`, `${path}.value`);
  }
  return null;
}

/**
 * Parse and validate an OpenTimelineIO JSON object back into a P1 board.
 * Never throws; returns { ok:true, board, stats } or { ok:false, code:'INVALID_OTIO', message, path }.
 */
export function otioToBoard(otio) {
  if (!isPlain(otio)) {
    return invalid('OTIO 数据必须是 JSON 对象', '$');
  }
  if (otio.OTIO_SCHEMA !== 'Timeline.1') {
    return invalid(`顶层 OTIO_SCHEMA 必须是 Timeline.1，实际为 ${String(otio.OTIO_SCHEMA)}`, '$.OTIO_SCHEMA');
  }
  let fps = OTIO_DEFAULT_FPS;
  if (otio.global_start_time !== undefined && otio.global_start_time !== null) {
    const gstErr = validateRationalTime(otio.global_start_time, '$.global_start_time');
    if (gstErr) return gstErr;
    fps = otio.global_start_time.rate;
  }
  if (!isPlain(otio.tracks)) {
    return invalid('缺少 tracks 对象', '$.tracks');
  }
  if (otio.tracks.OTIO_SCHEMA !== 'Stack.1') {
    return invalid(`tracks.OTIO_SCHEMA 必须是 Stack.1，实际为 ${String(otio.tracks.OTIO_SCHEMA)}`, '$.tracks.OTIO_SCHEMA');
  }
  if (!Array.isArray(otio.tracks.children) || otio.tracks.children.length === 0) {
    return invalid('tracks.children 必须是非空轨道数组', '$.tracks.children');
  }

  const videoTrack = otio.tracks.children[0];
  if (!isPlain(videoTrack)) {
    return invalid('首个轨道必须是对象', '$.tracks.children[0]');
  }
  if (videoTrack.OTIO_SCHEMA !== 'Track.1') {
    return invalid(`轨道 OTIO_SCHEMA 必须是 Track.1，实际为 ${String(videoTrack.OTIO_SCHEMA)}`, '$.tracks.children[0].OTIO_SCHEMA');
  }
  if (videoTrack.kind !== 'Video') {
    return invalid(`主轨道 kind 必须是 Video，实际为 ${String(videoTrack.kind)}`, '$.tracks.children[0].kind');
  }
  if (!Array.isArray(videoTrack.children)) {
    return invalid('轨道 children 必须是数组', '$.tracks.children[0].children');
  }

  const p1Root = isPlain(otio.metadata?.p1) ? otio.metadata.p1 : {};
  const boardBase = isPlain(p1Root.board) ? clone(p1Root.board) : {};
  const shots = [];
  let totalFrames = 0;
  let timelineFps = fps;
  let rateInitialized = otio.global_start_time !== undefined && otio.global_start_time !== null;

  for (let i = 0; i < videoTrack.children.length; i += 1) {
    const clip = videoTrack.children[i];
    const clipPath = `$.tracks.children[0].children[${i}]`;
    if (!isPlain(clip)) {
      return invalid(`第 ${i} 个 Clip 必须是对象`, clipPath);
    }
    if (clip.OTIO_SCHEMA !== 'Clip.2' && clip.OTIO_SCHEMA !== 'Clip.1') {
      return invalid(`Clip OTIO_SCHEMA 必须是 Clip.2，实际为 ${String(clip.OTIO_SCHEMA)}`, `${clipPath}.OTIO_SCHEMA`);
    }
    const sr = clip.source_range;
    if (!isPlain(sr)) {
      return invalid(`Clip ${clip.name || i} 缺少 source_range`, `${clipPath}.source_range`);
    }
    if (sr.OTIO_SCHEMA !== 'TimeRange.1') {
      return invalid(`source_range.OTIO_SCHEMA 必须是 TimeRange.1，实际为 ${String(sr.OTIO_SCHEMA)}`, `${clipPath}.source_range.OTIO_SCHEMA`);
    }
    const startErr = validateRationalTime(sr.start_time, `${clipPath}.source_range.start_time`, { requireNonNegative: true });
    if (startErr) return startErr;
    const durErr = validateRationalTime(sr.duration, `${clipPath}.source_range.duration`, { requirePositive: true });
    if (durErr) return durErr;

    const clipRate = sr.duration.rate;
    const frames = sr.duration.value;
    if (!rateInitialized) {
      timelineFps = clipRate;
      rateInitialized = true;
    }
    const durationSec = roundSec(frames, clipRate);
    totalFrames += Math.round(frames * (timelineFps / clipRate));

    const p1Meta = isPlain(clip.metadata?.p1) ? clone(clip.metadata.p1) : {};
    delete p1Meta.durationFrames;
    const id = isNonEmptyStr(p1Meta.id) ? p1Meta.id : (isNonEmptyStr(clip.name) ? clip.name : `shot-${i + 1}`);
    const caption = typeof p1Meta.caption === 'string'
      ? p1Meta.caption
      : (typeof p1Meta.text === 'string' ? p1Meta.text : (typeof clip.name === 'string' ? clip.name : ''));
    const text = typeof p1Meta.text === 'string' ? p1Meta.text : caption;
    const shot = {
      ...p1Meta,
      id,
      text,
      caption,
      speaker: typeof p1Meta.speaker === 'string' ? p1Meta.speaker : '',
      duration: durationSec,
    };
    shots.push(shot);
  }

  if (typeof boardBase.style !== 'string' || !boardBase.style.trim()) {
    boardBase.style = 'vn';
  }
  if (!Array.isArray(boardBase.resumed)) {
    boardBase.resumed = [];
  }
  const board = { ...boardBase, shots };
  const totalDuration = roundSec(totalFrames, timelineFps);

  return {
    ok: true,
    board,
    stats: {
      shotCount: shots.length,
      totalDuration,
      fps: timelineFps,
      frameCount: totalFrames,
    },
  };
}

function resolveStateSource(state, opts = {}) {
  const input = opts?.sceneData ?? opts?.board ?? state?.sceneData ?? state?.manifest ?? state?.board ?? state;
  const norm = normalizeSceneBoard(input);
  if (!norm.ok) return norm;
  const studioRev = Number.isInteger(opts?.studioRev)
    ? opts.studioRev
    : (Number.isInteger(state?.studioRev) ? state.studioRev : (norm.studioRev ?? 0));
  return { ok: true, board: norm.board, studioRev };
}

/**
 * Pure read-only preview of an OTIO export. Never mutates `state`.
 */
export function planOtioExport(state, opts = {}) {
  const src = resolveStateSource(state, opts);
  if (!src.ok) return src;
  const fps = opts?.fps === undefined ? OTIO_DEFAULT_FPS : opts.fps;
  const name = isNonEmptyStr(opts?.name)
    ? opts.name.trim()
    : (isNonEmptyStr(src.board.title) ? src.board.title.trim() : 'p1-board');
  const otio = boardToOtio(src.board, { fps, name });
  if (otio?.ok === false) return otio;

  const json = JSON.stringify(otio);
  const bytes = byteLen(json);
  const p1 = otio.metadata.p1;
  const artifactName = name.endsWith('.otio.json') ? name : `${name}.otio.json`;
  const planBody = {
    schema: OTIO_PLAN_SCHEMA,
    action: 'export_otio',
    studioRev: src.studioRev,
    fps,
    artifactName,
    shotCount: p1.shotCount,
    frameCount: p1.frameCount,
    totalDuration: p1.totalDuration,
    bytes,
  };
  const planId = `otio_${fnv1aHash(stableStringify({ ...planBody, otio }))}`;
  return {
    ok: true,
    planId,
    plan: { ...planBody, planId },
    otio,
    json,
    artifact: {
      name: artifactName,
      mime: OTIO_MIME,
      bytes,
      shotCount: p1.shotCount,
      totalDuration: p1.totalDuration,
      fps,
    },
  };
}

/**
 * Apply an OTIO export plan idempotently without changing `state.studioRev`.
 * Replaying the same commandId returns `{ ok:true, replayed:true, state, receipt }`.
 */
export function applyOtioExport(state, planOrOpts = {}) {
  const baseState = isPlain(state) ? state : {};
  const isPlan = isPlain(planOrOpts) && typeof planOrOpts.planId === 'string' && isPlain(planOrOpts.otio);
  const planRes = isPlan ? planOrOpts : planOtioExport(baseState, planOrOpts);
  if (!planRes || planRes.ok === false) {
    return planRes || invalid('无法生成 OTIO 导出计划', '$');
  }

  const commandId = isNonEmptyStr(planOrOpts?.commandId)
    ? planOrOpts.commandId.trim()
    : (isNonEmptyStr(planRes?.commandId) ? planRes.commandId.trim() : '');
  const receipts = isPlain(baseState.otioExportReceipts) ? baseState.otioExportReceipts : {};
  const preservedRev = Number.isInteger(baseState.studioRev)
    ? baseState.studioRev
    : (Number.isInteger(planRes.plan?.studioRev) ? planRes.plan.studioRev : undefined);

  if (commandId && isPlain(receipts[commandId])) {
    const prior = receipts[commandId];
    if (prior.planId === planRes.planId) {
      return {
        ok: true,
        replayed: true,
        state: clone(baseState),
        receipt: clone(prior),
        otio: clone(planRes.otio),
      };
    }
    return {
      ok: false,
      code: 'COMMAND_CONFLICT',
      message: `commandId ${commandId} 已被不同的导出计划占用`,
      commandId,
      planId: planRes.planId,
    };
  }

  const effectiveCommandId = commandId || `cmd_${planRes.planId}`;
  const receipt = {
    schema: OTIO_RECEIPT_SCHEMA,
    action: 'export_otio',
    planId: planRes.planId,
    commandId: effectiveCommandId,
    studioRev: preservedRev,
    artifact: clone(planRes.artifact),
  };

  const nextState = {
    ...clone(baseState),
    otioExportReceipts: {
      ...clone(receipts),
      [effectiveCommandId]: clone(receipt),
    },
  };
  if (preservedRev !== undefined) {
    nextState.studioRev = preservedRev;
  }

  return {
    ok: true,
    replayed: false,
    state: nextState,
    receipt,
    otio: clone(planRes.otio),
  };
}
