import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256, deepFreeze, deepClone } from '../src/core/adt.mjs';
import { createReliefScenario, logicMinutes, MINUTES_PER_TICK } from '../src/scenarios/relief_30m.mjs';
import { createThreeStreamState, stepThreeStreams, stepAutonomousTick } from '../src/streams/arbiter.mjs';
import { evaluateTextTrigger } from '../src/streams/text_trigger.mjs';
import { bridgeReliefToStreams } from '../src/scenarios/relief_bridge.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const TEXT = '她每天替哥哥留饭。除非哥哥亲口说不回来，否则再晚也等。';
const OUT = '今天天气真好，我想吃苹果。';
const WAIT = { kind: 'WAIT', actorId: 'aran' };
const NO_SHOW = (n) => Array.from({ length: n }, (_, i) => ({ type: 'NO_SHOW', day: i + 1 }));

const fresh = () => ({ world: createReliefScenario().worldState, streams: createThreeStreamState() });
const evalText = (extra = {}) => {
  const { world, streams } = fresh();
  const r = evaluateTextTrigger({ text: TEXT, worldState: world, streamState: streams, ...extra });
  assert.equal(r.tag, 'OK');
  return { world, streams, value: r.value };
};

test('isolated preview leaves worldState and streamState byte-identical and unmutated', () => {
  const { world, streams } = fresh();
  deepFreeze(world);
  deepFreeze(streams);
  const before = JSON.stringify({ world, streams });
  const h0 = sha256({ worldState: world, streamState: streams });
  const r = evaluateTextTrigger({ text: TEXT, worldState: world, streamState: streams, incomingEvents: NO_SHOW(2) });
  assert.equal(r.tag, 'OK');
  assert.equal(r.value.isolation.intact, true);
  assert.equal(r.value.isolation.before, h0);
  assert.equal(r.value.isolation.after, h0);
  assert.equal(sha256({ worldState: world, streamState: streams }), h0);
  assert.equal(JSON.stringify({ world, streams }), before);
  assert.ok(Object.isFrozen(world) && Object.isFrozen(streams.author));
  assert.ok(r.value.routes.length >= 2);
  const [keep, act] = r.value.routes;
  assert.notDeepEqual(keep.actions, act.actions);
  assert.ok(act.actions.length > keep.actions.length);
  assert.ok(r.value.deltaActions.length > 0);
  const again = evaluateTextTrigger({ text: TEXT, worldState: world, streamState: streams, incomingEvents: NO_SHOW(2) });
  assert.equal(sha256(again.value), sha256(r.value));
});

const finalHash = (ablation) => {
  const { world, streams, value } = evalText();
  const out = stepThreeStreams(world, streams, WAIT, { extraProposals: value.proposals, ablation });
  assert.equal(out.adt.tag, 'OK');
  return {
    hash: sha256({ w: out.worldState, s: out.streamState, e: out.effects }),
    accepted: out.adt.value.accepted,
    effects: out.effects,
  };
};

test('ablating A, G or S each gives a strictly different trajectory from the full baseline', () => {
  const base = finalHash({});
  const noA = finalHash({ author: false });
  const noG = finalHash({ game: false });
  const noS = finalHash({ sim: false });
  const hashes = [base.hash, noA.hash, noG.hash, noS.hash];
  assert.equal(new Set(hashes).size, 4);
  assert.ok(base.accepted.some((id) => id.startsWith('A1-')));
  assert.ok(base.accepted.some((id) => id.startsWith('G4-')));
  assert.ok(base.accepted.some((id) => id.startsWith('S4-')));
  assert.ok(!noA.accepted.some((id) => id.startsWith('A1-') || id.startsWith('A2-')));
  assert.ok(!noG.accepted.some((id) => id.startsWith('G1-') || id.startsWith('G4-')));
  assert.ok(!noS.accepted.some((id) => id.startsWith('S1-') || id.startsWith('S4-')));
  const cand = (ab) => evalText({ ablation: ab }).value.proposals.map((p) => p.id);
  const full = cand({});
  for (const k of ['author', 'game', 'sim']) assert.notDeepEqual(cand({ [k]: false }), full);
  assert.equal(cand({ author: false, game: false, sim: false }).length, 0);
});

test('without player input three clock steps still trace, detect habit drift and advance', () => {
  let { world, streams } = fresh();
  const tick0 = world.worldTick;
  const seen = [];
  for (let day = 0; day < 3; day += 1) {
    const ev = evaluateTextTrigger({ text: TEXT, worldState: world, streamState: streams, incomingEvents: NO_SHOW(day) });
    assert.equal(ev.tag, 'OK');
    const prevTick = world.worldTick;
    const out = stepThreeStreams(world, streams, null, { extraProposals: ev.value.proposals });
    assert.equal(out.adt.tag, 'OK');
    seen.push(out.adt.value.accepted);
    assert.ok(out.worldState.seq > world.seq);
    assert.ok(out.worldState.worldTick > prevTick);
    assert.ok(!out.effects.some((e) => e.type === 'PLAYER_ACTION'));
    assert.equal(out.streamState.game.history.length, streams.game.history.length);
    world = out.worldState;
    streams = out.streamState;
  }
  assert.ok(world.worldTick > tick0);
  assert.equal(world.worldTick, tick0 + 3);
  seen.forEach((acc) => {
    assert.ok(acc.some((id) => id.startsWith('S1-clock')));
    assert.ok(acc.some((id) => id.startsWith('S2-trace')));
  });
  assert.ok(!seen[0].some((id) => id.startsWith('S3-drift')));
  assert.ok(seen[1].some((id) => id.startsWith('S3-drift')));
  assert.ok(seen[2].some((id) => id.startsWith('S3-drift')));
  assert.ok(seen[2].some((id) => id.startsWith('A3-restraint')));
  assert.notDeepEqual(seen[0], seen[2]);
});

test('autonomous tick control group: no life proposals only moves the clock, bad input stays BAD_INPUT', () => {
  const { world, streams } = fresh();
  const out = stepAutonomousTick(world, streams);
  assert.equal(out.adt.tag, 'OK');
  assert.ok(out.worldState.worldTick > world.worldTick);
  assert.ok(!out.adt.value.accepted.some((id) => /^S[1-4]-/.test(id)));
  assert.ok(!out.effects.some((e) => /^LIFE_/.test(e.type)));
  assert.equal(stepThreeStreams(world, streams, undefined).adt.code, 'BAD_INPUT');
  assert.equal(stepThreeStreams(world, streams, 'x').adt.code, 'BAD_INPUT');
  assert.equal(stepAutonomousTick(null, streams).adt.code, 'BAD_INPUT');
});

test('relief bridge uses the one clock and never re-deducts or double counts', () => {
  const sc = createReliefScenario();
  const scBefore = sha256(sc);
  const frozen = deepFreeze(deepClone({ ...sc, debt: 3000, resentment: 2500, stock: 5 }));
  const r1 = bridgeReliefToStreams(frozen, createThreeStreamState(), TEXT);
  assert.equal(r1.tag, 'OK');
  assert.equal(r1.value.clock.worldTick, frozen.worldState.worldTick);
  assert.equal(r1.value.clock.minutes, logicMinutes(frozen));
  assert.equal(r1.value.clock.minutes, frozen.worldState.worldTick * MINUTES_PER_TICK);
  assert.equal(r1.value.streamState.author.debts.aran, 3000);
  assert.equal(r1.value.streamState.author.relations['aran|lin'].resentment, 2500);
  assert.equal(r1.value.params.known.resourceLeft, 5);
  assert.equal(r1.value.scenarioState.stock, 5);
  assert.equal(r1.value.scenarioState.debt, 3000);
  const r2 = bridgeReliefToStreams(frozen, r1.value.streamState, TEXT);
  assert.equal(r2.tag, 'OK');
  assert.equal(sha256(r2.value.streamState), sha256(r1.value.streamState));
  assert.equal(r2.value.streamState.author.debts.aran, 3000);
  assert.deepEqual(r2.value.proposals.map((p) => p.idempotencyKey), r1.value.proposals.map((p) => p.idempotencyKey));
  assert.equal(r2.value.arbitration.duplicates.length, 0);
  assert.equal(sha256(createReliefScenario()), scBefore);
  const skipped = bridgeReliefToStreams(frozen, createThreeStreamState(), OUT);
  assert.equal(skipped.tag, 'SKIP');
  assert.equal(bridgeReliefToStreams(null, null, TEXT).code, 'BAD_SCENARIO');
  const conflict = bridgeReliefToStreams(frozen, createThreeStreamState(), '库存还剩9，议会核查。');
  assert.equal(conflict.code, 'PARAM_CONFLICT');
});

test('real subprocess CLI --mode text-trigger: life text, out-of-domain text, q', () => {
  const input = [TEXT, OUT, 'q'].join('\n') + '\n';
  const r = spawnSync(process.execPath, ['src/cli/play.mjs', '--mode', 'text-trigger'], {
    cwd: ROOT, input, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  for (const head of ['【六层逻辑解析】', '【三流触发方案】', '【预演对比与下一手变化】', '【超域输入】', '再见']) {
    assert.ok(r.stdout.includes(head), head);
  }
  assert.ok(r.stdout.includes('哥哥'));
  assert.ok(r.stdout.includes('留饭'));
  assert.equal(r.stderr, '');
  assert.ok(r.stdout.indexOf('【六层逻辑解析】') < r.stdout.indexOf('【超域输入】'));
});

const listMjs = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : listMjs(p);
    return d.name.endsWith('.mjs') ? [p] : [];
  });
const importsOf = (text) => [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
const NEWLINE_SPLIT = '.split(' + String.fromCharCode(39) + String.fromCharCode(92) + 'n' + String.fromCharCode(39) + ')';
const NEW_FILES = [
  'src/ir/life_triggers.mjs', 'src/streams/text_trigger.mjs', 'src/scenarios/relief_bridge.mjs', 'src/streams/protocol.mjs',
  'src/streams/arbiter.mjs', 'src/cli/play.mjs', 'test/p2_1_semantics.test.mjs', 'test/p2_1_integration.test.mjs',
];

test('static scan: eight files width, no newline split, no external deps, acyclic downward DAG', () => {
  for (const f of NEW_FILES) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => assert.ok([...line].length <= 140, `${f}:${i + 1} too wide`));
    assert.ok(!text.includes(NEWLINE_SPLIT), f);
    for (const d of importsOf(text)) assert.ok(d.startsWith('.') || d.startsWith('node:'), `${f} imports ${d}`);
  }
  const graph = new Map();
  for (const file of listMjs(join(ROOT, 'src'))) {
    const deps = importsOf(readFileSync(file, 'utf8')).filter((d) => d.startsWith('.')).map((d) => resolve(file, '..', d));
    graph.set(file, deps);
  }
  const state = new Map();
  const visit = (n, trail) => {
    assert.notEqual(state.get(n), 1, `cycle: ${[...trail, n].join(' -> ')}`);
    if (state.get(n) === 2) return;
    state.set(n, 1);
    for (const d of graph.get(n) || []) visit(d, [...trail, n]);
    state.set(n, 2);
  };
  for (const n of graph.keys()) visit(n, []);
  const rank = (f) => ['core', 'ir', 'streams', 'scenarios', 'shell', 'cli'].findIndex((l) => f.includes(join(ROOT, 'src', l)));
  for (const [file, deps] of graph) {
    if (file.includes(join(ROOT, 'src', 'core'))) assert.ok(deps.every((d) => rank(d) === 0), file);
    if (file.endsWith('life_triggers.mjs') || file.endsWith('text_trigger.mjs')) {
      assert.ok(deps.every((d) => !d.includes(join(ROOT, 'src', 'cli')) && !d.includes(join(ROOT, 'src', 'scenarios'))), file);
    }
  }
  assert.deepEqual(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies, {});
});
