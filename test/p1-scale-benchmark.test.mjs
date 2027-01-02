import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  BENCH_SHOT_COUNT,
  BENCH_EVENT_COUNT,
  STAGE_MAX_MS,
  TOTAL_MAX_MS,
  runScaleBenchmark,
} from '../scripts/bench_scale.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SCRIPT_PATH = join(ROOT, 'scripts', 'bench_scale.mjs');
const TEST_PATH = join(ROOT, 'test', 'p1-scale-benchmark.test.mjs');

function assertMaxColumns(filePath, maxCols = 140) {
  const text = readFileSync(filePath, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const len = lines[i].length;
    assert.ok(
      len <= maxCols,
      `${filePath}:${i + 1} exceeds ${maxCols} columns (got ${len})`,
    );
  }
}

test('scale benchmark executes real 1000-shot and 10000-event workloads within thresholds', () => {
  const result = runScaleBenchmark();

  assert.equal(result.ok, true, `checks failed: ${JSON.stringify(result.checks)}`);
  assert.equal(result.shots, BENCH_SHOT_COUNT);
  assert.equal(result.shots, 1000);
  assert.equal(result.clips, 2000);
  assert.equal(result.events, BENCH_EVENT_COUNT);
  assert.equal(result.events, 10000);
  assert.equal(result.claims, 1000);

  // Verify real non-empty outputs from production functions.
  assert.ok(result.sampleCaption.length > 0, 'sampleBoard caption should be non-empty');
  assert.ok(result.boardDuration >= 2000, 'boardDuration should reflect 1000 shots');
  assert.equal(result.timelineDuration, result.boardDuration);
  assert.ok(result.manifestUrls > 0, 'playbackManifest urls should be non-empty');
  assert.equal(result.executedFirst, 10000);
  assert.equal(result.skippedDedupeFull, 10000);
  assert.equal(result.appliedKeysWindow, 512);
  assert.equal(result.skippedDedupeWindow, 512);
  assert.ok(result.arbitrationConflicts > 0, 'arbitrateRenderClaims should report conflicts');

  // Verify timing metrics and thresholds.
  assert.ok(result.stages.length >= 8, 'expected all benchmark stages recorded');
  for (const stage of result.stages) {
    assert.equal(typeof stage.name, 'string');
    assert.ok(stage.name.length > 0);
    assert.ok(Number.isFinite(stage.ms) && stage.ms > 0, `${stage.name} ms=${stage.ms}`);
    assert.ok(
      stage.ms <= STAGE_MAX_MS,
      `${stage.name} exceeded stage threshold: ${stage.ms}ms > ${STAGE_MAX_MS}ms`,
    );
  }
  assert.ok(Number.isFinite(result.totalMs) && result.totalMs > 0);
  assert.ok(
    result.totalMs <= TOTAL_MAX_MS,
    `totalMs exceeded threshold: ${result.totalMs}ms > ${TOTAL_MAX_MS}ms`,
  );
  assert.ok(
    result.maxStageMs <= STAGE_MAX_MS,
    `maxStageMs exceeded threshold: ${result.maxStageMs}ms > ${STAGE_MAX_MS}ms`,
  );
});

test('benchmark script and test file stay within 140 columns per line', () => {
  assertMaxColumns(SCRIPT_PATH, 140);
  assertMaxColumns(TEST_PATH, 140);
});
