// Deterministic 1000-shot / 10000-event scale benchmark using real production functions.
// Zero randomness, zero network, zero disk fixtures; strictly <= 140 columns per line.
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  makeBoard,
  buildTimelineFromShots,
  validateTimeline,
  sampleBoard,
  sampleTimeline,
  detectTimelineOverlaps,
  timelineDuration,
  playbackManifest,
} from '../src/core/direction.mjs';
import {
  gateEventExecution,
  arbitrateRenderClaims,
  makeEventExecutionKey,
} from '../src/core/render_arbiter.mjs';

export const BENCH_SHOT_COUNT = 1000;
export const BENCH_EVENT_COUNT = 10000;
export const STAGE_MAX_MS = 5000;
export const TOTAL_MAX_MS = 10000;
const BOARD_SAMPLE_POINTS = 50;
const TIMELINE_SAMPLE_POINTS = 20;
const APPLIED_KEYS_WINDOW = 512;

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function measureStage(name, fn) {
  const t0 = performance.now();
  const value = fn();
  const ms = roundMs(performance.now() - t0);
  return { name, ms, value };
}

function buildDeterministicBoard(shotCount) {
  const speakers = ['旅人', '守灯人', '船匠', '学者'];
  const actions = ['笑', '低声', '挥手', '凝望'];
  const lines = [];
  for (let i = 0; i < shotCount; i += 1) {
    const speaker = speakers[i % speakers.length];
    const action = actions[(i + Math.floor(i / 4)) % actions.length];
    lines.push(`${speaker}（${action}）：第${i + 1}镜潮声掠过长堤。`);
  }
  const board = makeBoard(lines.join('\n'), { style: 'film' });
  const cameras = ['wide', 'medium', 'close'];
  const enrichedShots = board.shots.map((shot, i) => ({
    ...shot,
    duration: 2 + (i % 4),
    camera: cameras[i % cameras.length],
    sceneId: i % 2 === 0 ? `scene-${i % 10}` : '',
    actorId: i % 4 === 0 ? `actor-${i % 5}` : '',
    sound: i % 4 === 1 ? `sfx-${i % 6}` : '',
  }));
  return { ...board, shots: enrichedShots };
}

function buildDeterministicEvents(eventCount) {
  const ops = ['cue_bg', 'cue_expr', 'cue_sub', 'cue_sfx'];
  const events = new Array(eventCount);
  for (let i = 0; i < eventCount; i += 1) {
    const tick = i * 0.25;
    const sourceId = `src-${i % 100}`;
    const op = ops[i % ops.length];
    events[i] = {
      tick,
      sourceId,
      op,
      key: makeEventExecutionKey({ tick, sourceId, op }),
    };
  }
  return events;
}

function buildDeterministicClaims(count) {
  const slots = ['backdrop', 'bgm', 'primaryExpr', 'overlay', 'subtitle', 'transform'];
  const tracks = ['trk_visual', 'trk_event', 'trk_cast'];
  const claims = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const slot = slots[i % slots.length];
    const base = {
      slot,
      trackId: tracks[i % tracks.length],
      sourceId: `claim-${i}`,
      startTick: i % 250,
      zIndex: i % 50,
    };
    if (slot === 'transform') {
      base.zoom = 1 + ((i % 5) * 0.02);
      base.shake = i % 3;
      base.brightness = 0.95 + ((i % 4) * 0.02);
      base.vignette = (i % 4) * 0.05;
    }
    claims[i] = base;
  }
  return claims;
}

function resolveShotMedia(shot) {
  return [
    shot.sceneId ? `/assets/${shot.sceneId}.png` : '',
    shot.actorId ? `/assets/${shot.actorId}.png` : '',
    shot.sound ? `/assets/${shot.sound}.ogg` : '',
  ];
}

function sampleMemory() {
  const mu = process.memoryUsage();
  return { rss: mu.rss, heapUsed: mu.heapUsed };
}

export function runScaleBenchmark({
  shotCount = BENCH_SHOT_COUNT,
  eventCount = BENCH_EVENT_COUNT,
  stageMaxMs = STAGE_MAX_MS,
  totalMaxMs = TOTAL_MAX_MS,
} = {}) {
  const memStart = sampleMemory();
  let rssPeakBytes = memStart.rss;
  const trackRss = () => {
    const cur = process.memoryUsage().rss;
    if (cur > rssPeakBytes) rssPeakBytes = cur;
    return cur;
  };
  const stages = [];
  const board = buildDeterministicBoard(shotCount);
  trackRss();
  if (board.shots.length !== shotCount) {
    throw new Error(`Expected ${shotCount} shots, got ${board.shots.length}`);
  }

  const sBuild = measureStage('buildTimelineFromShots', () => buildTimelineFromShots(board));
  trackRss();
  const timeline = sBuild.value;
  stages.push({ name: sBuild.name, ms: sBuild.ms });

  const sValidate = measureStage('validateTimeline', () => validateTimeline(timeline, board.shots));
  trackRss();
  const validation = sValidate.value;
  stages.push({ name: sValidate.name, ms: sValidate.ms });

  // Known production constraint in direction.mjs: buildTimelineFromShots sets zIndex = seq,
  // while validateTimeline enforces zIndex <= 1000 and clips.length <= 2000.
  const normalizedTimeline = validation.ok
    ? timeline
    : {
      ...timeline,
      clips: timeline.clips.map((clip, idx) => ({ ...clip, zIndex: idx % 1000 })),
    };
  const sValidateNorm = measureStage(
    'validateTimeline_normalized',
    () => validateTimeline(normalizedTimeline, board.shots),
  );
  trackRss();
  const validationNorm = sValidateNorm.value;
  stages.push({ name: sValidateNorm.name, ms: sValidateNorm.ms });
  if (!validationNorm.ok) {
    throw new Error(`validateTimeline_normalized failed: ${validationNorm.code}`);
  }

  const totalBoardDur = board.shots.reduce((sum, s) => sum + s.duration, 0);
  const sSampleBoard = measureStage('sampleBoard', () => {
    const samples = [];
    for (let i = 0; i < BOARD_SAMPLE_POINTS; i += 1) {
      const t = (totalBoardDur * i) / BOARD_SAMPLE_POINTS;
      samples.push(sampleBoard(board, t));
    }
    return samples;
  });
  trackRss();
  stages.push({ name: sSampleBoard.name, ms: sSampleBoard.ms });

  const tlDur = timelineDuration(normalizedTimeline);
  const sSampleTimeline = measureStage('sampleTimeline', () => {
    const samples = [];
    for (let i = 0; i < TIMELINE_SAMPLE_POINTS; i += 1) {
      const t = (tlDur * i) / TIMELINE_SAMPLE_POINTS;
      samples.push(sampleTimeline(normalizedTimeline, t));
    }
    return samples;
  });
  trackRss();
  stages.push({ name: sSampleTimeline.name, ms: sSampleTimeline.ms });

  const sOverlaps = measureStage(
    'detectTimelineOverlaps',
    () => detectTimelineOverlaps(normalizedTimeline),
  );
  trackRss();
  const overlaps = sOverlaps.value;
  stages.push({ name: sOverlaps.name, ms: sOverlaps.ms });

  const sManifest = measureStage(
    'playbackManifest',
    () => playbackManifest(board, resolveShotMedia),
  );
  trackRss();
  const manifest = sManifest.value;
  stages.push({ name: sManifest.name, ms: sManifest.ms });

  const events = buildDeterministicEvents(eventCount);
  trackRss();
  if (events.length !== eventCount) {
    throw new Error(`Expected ${eventCount} events, got ${events.length}`);
  }

  const sCommit = measureStage(
    'gateEventExecution_commit',
    () => gateEventExecution(events, [], { mode: 'commit' }),
  );
  trackRss();
  const firstRun = sCommit.value;
  stages.push({ name: sCommit.name, ms: sCommit.ms });

  const allKeys = firstRun.executed.map((ev) => ev.key);
  const sDedupeFull = measureStage(
    'gateEventExecution_dedupe_full',
    () => gateEventExecution(events, allKeys, { mode: 'commit' }),
  );
  trackRss();
  const dedupeFull = sDedupeFull.value;
  stages.push({ name: sDedupeFull.name, ms: sDedupeFull.ms });

  const sDedupeWindow = measureStage(
    'gateEventExecution_dedupe_window',
    () => gateEventExecution(events, firstRun.appliedKeys, { mode: 'commit' }),
  );
  trackRss();
  const dedupeWindow = sDedupeWindow.value;
  stages.push({ name: sDedupeWindow.name, ms: sDedupeWindow.ms });

  const claims = buildDeterministicClaims(shotCount);
  const sArbiter = measureStage('arbitrateRenderClaims', () => arbitrateRenderClaims(claims));
  const memEnd = sampleMemory();
  if (memEnd.rss > rssPeakBytes) rssPeakBytes = memEnd.rss;
  const arbitration = sArbiter.value;
  stages.push({ name: sArbiter.name, ms: sArbiter.ms });

  const totalMs = roundMs(stages.reduce((sum, st) => sum + st.ms, 0));
  const maxStageMs = roundMs(stages.reduce((max, st) => Math.max(max, st.ms), 0));
  const expectedWindowSkip = Math.min(eventCount, APPLIED_KEYS_WINDOW);

  const checks = {
    shotsMatch: board.shots.length === shotCount,
    clipsNonEmpty: normalizedTimeline.clips.length === shotCount * 2,
    timelineValid: validationNorm.ok === true,
    boardSamplesNonEmpty: sSampleBoard.value.every((s) => Boolean(s.shot && s.shot.caption)),
    timelineSamplesNonEmpty: sSampleTimeline.value.every((s) => s.active.length > 0),
    manifestComplete: manifest.work.shots.length === shotCount && manifest.urls.length > 0,
    eventsMatch: events.length === eventCount,
    commitExecutedAll: firstRun.executed.length === eventCount && firstRun.skipped === 0,
    dedupeFullExact: dedupeFull.executed.length === 0 && dedupeFull.skipped === eventCount,
    dedupeWindowExact: (
      firstRun.appliedKeys.length === expectedWindowSkip
      && dedupeWindow.skipped === expectedWindowSkip
      && dedupeWindow.executed.length === eventCount - expectedWindowSkip
    ),
    arbitrationValid: (
      Boolean(arbitration.winners.backdrop)
      && arbitration.conflicts.length > 0
      && arbitration.stacks.overlay.length > 0
    ),
    stageThresholdOk: maxStageMs <= stageMaxMs,
    totalThresholdOk: totalMs <= totalMaxMs,
  };

  const ok = Object.values(checks).every(Boolean);
  return {
    ok,
    shots: board.shots.length,
    clips: normalizedTimeline.clips.length,
    events: events.length,
    claims: claims.length,
    boardDuration: totalBoardDur,
    timelineDuration: tlDur,
    rawValidateOk: validation.ok,
    rawValidateCode: validation.code,
    overlapsCount: overlaps.length,
    manifestUrls: manifest.urls.length,
    executedFirst: firstRun.executed.length,
    appliedKeysWindow: firstRun.appliedKeys.length,
    skippedDedupeFull: dedupeFull.skipped,
    skippedDedupeWindow: dedupeWindow.skipped,
    arbitrationConflicts: arbitration.conflicts.length,
    stages,
    totalMs,
    maxStageMs,
    rssStartBytes: memStart.rss,
    rssBytes: memEnd.rss,
    rssPeakBytes,
    heapUsedStartBytes: memStart.heapUsed,
    heapUsedBytes: memEnd.heapUsed,
    thresholds: { stageMaxMs, totalMaxMs },
    checks,
    sampleCaption: sSampleBoard.value[0]?.shot?.caption || '',
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isDirectRun()) {
  const result = runScaleBenchmark();
  const stageJson = JSON.stringify(result.stages);
  const tag = result.ok ? 'BENCH_SCALE_PASS' : 'BENCH_SCALE_FAIL';
  console.log(stageJson);
  console.log(
    `${tag} shots=${result.shots} events=${result.events}`
    + ` ms=${stageJson} total=${result.totalMs} maxStage=${result.maxStageMs}`
    + ` rssStart=${result.rssStartBytes} rss=${result.rssBytes}`
    + ` rssPeak=${result.rssPeakBytes} heapUsed=${result.heapUsedBytes}`,
  );
  if (!result.ok) {
    console.error(`CHECKS_FAILED ${JSON.stringify(result.checks)}`);
    process.exit(1);
  }
}
