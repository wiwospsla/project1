// test/r15-phase2-four-axis.test.mjs
// R15 Phase 2: Strict 4-axis story separation verification.
// Covers:
//   1. Independent KV keys per axis & story stream whitelist + STREAM_DISABLED / CROSS_STREAM_WRITE_DENIED.
//   2. Cross-axis immutability: updating shot_order leaves world_causality hash/content byte-identical (and vice versa).
//   3. Real @casl/ability ABAC filtering: player cannot see private facts / undisclosed disclosures; author/gm can.
//   4. Real @dagrejs/dagre graph layout: changing graph nodes/edges changes computed x/y coordinates.
//   5. Independent HTTP endpoints (/api/story/axes, /api/story/axis/:axis?viewer=) & no mixed axis payloads.
//   6. Frontend 4-axis tab view structural isolation (unique selectors, no mixed panel data).
//   7. Repo guards: package.json dependencies === {}, line width <= 140, server <= 1180 lines.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import caslPkg from '../src/core/vendor/casl-ability/dist/cjs/index.cjs';

const { subject } = caslPkg;
import {
  FOUR_AXIS_IDS,
  AXIS_KV_KEYS,
  resolveFourAxisState,
  resolveSingleAxis,
  planAxisUpdate,
  applyAxisUpdate,
  buildViewerAbility,
  computeDagreLayout,
  projectAxisView,
  getFourAxisMeta,
} from '../src/core/story_four_axis.mjs';
import {
  STREAM_WRITE_WHITELIST,
  planStreamToggle,
  applyStreamToggle,
  resolveThreeStreamState,
  writeStreamKv,
} from '../src/core/three_stream_runtime.mjs';
import { handleStoryAxisRoute } from '../src/ui/routes/story_axis_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeKv() {
  const map = new Map();
  return {
    map,
    getKv: (k) => (map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null),
    setKv: (k, v) => map.set(k, JSON.parse(JSON.stringify(v))),
  };
}

test('four axes have distinct KV keys registered in story stream whitelist', () => {
  const keys = Object.values(AXIS_KV_KEYS);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 4, 'every axis must have its own unique KV key');
  for (const key of keys) {
    assert.ok(STREAM_WRITE_WHITELIST.story.includes(key), `story whitelist missing ${key}`);
    assert.equal(STREAM_WRITE_WHITELIST.world.includes(key), false, `world whitelist must not include ${key}`);
    assert.equal(STREAM_WRITE_WHITELIST.gamelet.includes(key), false, `gamelet whitelist must not include ${key}`);
  }
});

test('writeStreamKv enforces STREAM_DISABLED and CROSS_STREAM_WRITE_DENIED for axis keys', () => {
  const kv = makeKv();
  const key = AXIS_KV_KEYS.shot_order;

  // Cross-stream write from world stream must be denied.
  const crossWorld = writeStreamKv(kv, 'world', key, { probe: 1 });
  assert.equal(crossWorld.ok, false);
  assert.equal(crossWorld.code, 'CROSS_STREAM_WRITE_DENIED');

  // Cross-stream write from gamelet stream must be denied.
  const crossGamelet = writeStreamKv(kv, 'gamelet', key, { probe: 1 });
  assert.equal(crossGamelet.ok, false);
  assert.equal(crossGamelet.code, 'CROSS_STREAM_WRITE_DENIED');

  // Disabling story stream blocks applyAxisUpdate with STREAM_DISABLED.
  const curStream = resolveThreeStreamState(kv);
  const disablePlan = planStreamToggle(curStream, { stream: 'story', on: false });
  assert.equal(applyStreamToggle(kv, disablePlan, { commandId: 'disable_story_p2' }).ok, true);

  const state = resolveFourAxisState(kv);
  const shotPlan = planAxisUpdate(state, { axis: 'shot_order', patch: { order: ['shot_f3', 'shot_f2', 'shot_f1'] } });
  const denied = applyAxisUpdate(kv, shotPlan, { commandId: 'shot_blocked_1' });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'STREAM_DISABLED');
  assert.equal(kv.map.has(key), false);
});

test('cross-axis immutability: updating shot_order leaves world_causality unchanged and vice versa', () => {
  const kv = makeKv();

  // Seed both axes explicitly so both exist in KV.
  const seed0 = resolveFourAxisState(kv);
  const pShot0 = planAxisUpdate(seed0, { axis: 'shot_order', patch: { syuzhetMode: 'dramatic_irony' } });
  assert.equal(applyAxisUpdate(kv, pShot0, { commandId: 'seed_shot_1' }).ok, true);

  const seed1 = resolveFourAxisState(kv);
  const pCause0 = planAxisUpdate(seed1, {
    axis: 'world_causality',
    patch: { addFact: { id: 'f_seed', tick: 3, text: 'Seeded public fact', visibility: 'public' } },
  });
  assert.equal(applyAxisUpdate(kv, pCause0, { commandId: 'seed_cause_1' }).ok, true);

  // Snapshot world_causality before mutating shot_order.
  const beforeCauseRaw = JSON.stringify(kv.getKv(AXIS_KV_KEYS.world_causality));
  const beforeCauseDoc = resolveSingleAxis(kv, 'world_causality');
  const beforeShotDoc = resolveSingleAxis(kv, 'shot_order');

  // Mutate shot_order only.
  const pShot1 = planAxisUpdate(beforeShotDoc, {
    axis: 'shot_order',
    patch: { syuzhetMode: 'mystery', order: ['shot_f3', 'shot_f1', 'shot_f2'] },
  });
  const resShot1 = applyAxisUpdate(kv, pShot1, { commandId: 'upd_shot_2' });
  assert.equal(resShot1.ok, true);
  assert.equal(resShot1.replayed, false);
  assert.equal(resShot1.doc.version, beforeShotDoc.version + 1);
  assert.notEqual(resShot1.doc.hash, beforeShotDoc.hash);

  // Replaying same commandId is idempotent.
  const replayShot1 = applyAxisUpdate(kv, pShot1, { commandId: 'upd_shot_2' });
  assert.equal(replayShot1.ok, true);
  assert.equal(replayShot1.replayed, true);
  assert.equal(replayShot1.doc.version, resShot1.doc.version);

  // Assert world_causality is byte-for-byte identical.
  assert.equal(JSON.stringify(kv.getKv(AXIS_KV_KEYS.world_causality)), beforeCauseRaw);
  assert.equal(resolveSingleAxis(kv, 'world_causality').hash, beforeCauseDoc.hash);
  assert.equal(resolveSingleAxis(kv, 'world_causality').version, beforeCauseDoc.version);

  // Now reverse: snapshot shot_order and mutate world_causality.
  const beforeShotRaw = JSON.stringify(kv.getKv(AXIS_KV_KEYS.shot_order));
  const pCause1 = planAxisUpdate(beforeCauseDoc, {
    axis: 'world_causality',
    patch: { addFact: { id: 'f_secret_x', tick: 4, text: 'Secret X', visibility: 'private' } },
  });
  const resCause1 = applyAxisUpdate(kv, pCause1, { commandId: 'upd_cause_2' });
  assert.equal(resCause1.ok, true);
  assert.equal(resCause1.doc.version, beforeCauseDoc.version + 1);
  assert.notEqual(resCause1.doc.hash, beforeCauseDoc.hash);

  // Assert shot_order is byte-for-byte identical.
  assert.equal(JSON.stringify(kv.getKv(AXIS_KV_KEYS.shot_order)), beforeShotRaw);
  assert.equal(resolveSingleAxis(kv, 'shot_order').hash, resShot1.doc.hash);
  assert.equal(resolveSingleAxis(kv, 'shot_order').version, resShot1.doc.version);
});

test('anti-fake @casl/ability ABAC: switching viewer/rules changes allowed results and hides private facts from player', () => {
  const kv = makeKv();
  // Explicitly add a private fact and a public fact.
  const causeState = resolveSingleAxis(kv, 'world_causality');
  const p1 = planAxisUpdate(causeState, {
    axis: 'world_causality',
    patch: { addFact: { id: 'f_priv_secret', tick: 5, text: 'Only GM/author sees this', visibility: 'private' } },
  });
  assert.equal(applyAxisUpdate(kv, p1, { commandId: 'add_priv_fact' }).ok, true);

  // Direct ability.can proof (input rule/subject change -> output boolean changes).
  const playerAb = buildViewerAbility('player');
  const authorAb = buildViewerAbility('author');
  const gmAb = buildViewerAbility('gm');
  const charVentiAb = buildViewerAbility('venti', { knownFactIds: ['f1', 'f3'] });

  const privateFactSubject = subject('Fact', { id: 'f_priv_secret', visibility: 'private' });
  const publicFactSubject = subject('Fact', { id: 'f2', visibility: 'public' });
  const undisclosedSubject = subject('Disclosure', { id: 'disc_1', disclosed: false, visibility: 'private' });

  assert.equal(playerAb.engine, '@casl/ability@7.1.4');
  assert.equal(playerAb.ability.can('read', publicFactSubject), true);
  assert.equal(playerAb.ability.can('read', privateFactSubject), false);
  assert.equal(playerAb.ability.can('read', undisclosedSubject), false);
  assert.equal(authorAb.ability.can('read', privateFactSubject), true);
  assert.equal(gmAb.ability.can('read', privateFactSubject), true);
  assert.equal(authorAb.ability.can('read', undisclosedSubject), true);
  assert.equal(charVentiAb.ability.can('read', subject('Fact', { id: 'f1', visibility: 'private' })), true);
  assert.equal(charVentiAb.ability.can('read', privateFactSubject), false);

  // Projection proof on audience_view axis.
  const playerView = projectAxisView(kv, 'audience_view', { viewer: 'player' });
  const authorView = projectAxisView(kv, 'audience_view', { viewer: 'author' });
  const gmView = projectAxisView(kv, 'audience_view', { viewer: 'gm' });

  assert.equal(playerView.audience_view.visibleFactIds.includes('f1'), false, 'player must not see private f1');
  assert.equal(playerView.audience_view.visibleFactIds.includes('f3'), false, 'player must not see private f3');
  assert.equal(playerView.audience_view.visibleFactIds.includes('f_priv_secret'), false, 'player must not see f_priv_secret');
  assert.equal(playerView.audience_view.visibleFactIds.includes('f2'), true, 'player must see public f2');
  assert.ok(playerView.audience_view.hiddenFactCount >= 3);
  assert.equal(playerView.audience_view.visibleDisclosures.some((d) => d.id === 'disc_1'), false);

  assert.equal(authorView.audience_view.visibleFactIds.includes('f_priv_secret'), true);
  assert.equal(authorView.audience_view.visibleFactIds.includes('f1'), true);
  assert.equal(authorView.audience_view.hiddenFactCount, 0);
  assert.equal(gmView.audience_view.visibleFactIds.includes('f_priv_secret'), true);
  assert.notDeepEqual(playerView.audience_view.visibleFactIds, authorView.audience_view.visibleFactIds);
});

test('anti-fake @dagrejs/dagre layout: changing graph nodes/edges changes computed coordinates', () => {
  const layoutA = computeDagreLayout({
    nodes: [
      { id: 'n1', width: 120, height: 40 },
      { id: 'n2', width: 120, height: 40 },
    ],
    edges: [{ from: 'n1', to: 'n2' }],
    rankdir: 'LR',
  });
  assert.equal(layoutA.engine, '@dagrejs/dagre@3.1.5');
  assert.equal(typeof layoutA.nodes[0].x, 'number');
  assert.equal(typeof layoutA.nodes[0].y, 'number');
  assert.ok(layoutA.nodes.find((n) => n.id === 'n2').x > layoutA.nodes.find((n) => n.id === 'n1').x);

  // Add a branching node and extra edges -> coordinates and graph bounding box must change.
  const layoutB = computeDagreLayout({
    nodes: [
      { id: 'n1', width: 120, height: 40 },
      { id: 'n2', width: 120, height: 40 },
      { id: 'n3', width: 120, height: 40 },
      { id: 'n4', width: 120, height: 40 },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n1', to: 'n3' },
      { from: 'n2', to: 'n4' },
      { from: 'n3', to: 'n4' },
    ],
    rankdir: 'LR',
  });
  assert.notEqual(layoutB.width, layoutA.width);
  assert.notEqual(layoutB.height, layoutA.height);
  assert.notDeepEqual(
    layoutB.nodes.find((n) => n.id === 'n2'),
    layoutA.nodes.find((n) => n.id === 'n2'),
  );
  assert.ok(layoutB.edges.every((e) => Array.isArray(e.points) && e.points.length >= 2));
});

test('independent HTTP axis routes return only the requested axis and metadata endpoint reports all 4 keys', async () => {
  const kv = makeKv();
  const call = async (method, pathAndQuery, body = null) => {
    let statusCode = 0;
    let payload = null;
    const url = new URL(`http://127.0.0.1${pathAndQuery}`);
    const ctx = {
      getKv: kv.getKv,
      setKv: kv.setKv,
      url,
      readBody: async () => body,
      sendJson: (_res, code, data) => {
        statusCode = code;
        payload = data;
      },
    };
    const handled = await handleStoryAxisRoute({
      method,
      pathname: url.pathname,
      request: {},
      response: {},
      ctx,
    });
    return { handled, statusCode, payload };
  };

  const metaRes = await call('GET', '/api/story/axes');
  assert.equal(metaRes.handled, true);
  assert.equal(metaRes.statusCode, 200);
  assert.equal(metaRes.payload.ok, true);
  assert.deepEqual(Object.keys(metaRes.payload.axes), [...FOUR_AXIS_IDS]);

  for (const axis of FOUR_AXIS_IDS) {
    const res = await call('GET', `/api/story/axis/${axis}?viewer=player`);
    assert.equal(res.handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.axis, axis);
    assert.equal(res.payload.key, AXIS_KV_KEYS[axis]);
    assert.ok(axis in res.payload);
    for (const other of FOUR_AXIS_IDS) {
      if (other === axis) continue;
      assert.equal(other in res.payload, false, `GET /api/story/axis/${axis} must not leak ${other}`);
    }
  }

  const invalidRes = await call('GET', '/api/story/axis/not_real');
  assert.equal(invalidRes.handled, true);
  assert.equal(invalidRes.statusCode, 404);
});

test('frontend 4-axis tab view defines isolated selectors with no mixed axis fields', () => {
  const src = readFileSync(resolve(ROOT, 'src/ui/static/story_map_viz.js'), 'utf8');
  for (const axis of FOUR_AXIS_IDS) {
    assert.ok(src.includes(`smv-axis-tab-\${axisId}`) || src.includes(axis));
    assert.ok(src.includes(AXIS_KV_KEYS[axis]), `story_map_viz.js must reference KV key ${AXIS_KV_KEYS[axis]}`);
  }
  assert.ok(src.includes('id: \'smv-four-axis-panel\''));
  assert.ok(src.includes('id: `smv-axis-tab-${axisId}`'));
  assert.ok(src.includes('id: `smv-axis-view-${axisId}`'));
  assert.ok(src.includes('id: `smv-axis-svg-${axisId}`'));
  assert.ok(src.includes('id: `smv-axis-json-${axisId}`'));
  assert.ok(src.includes('id: \'smv-axis-viewer-select\''));
  assert.ok(src.includes('export async function loadFourAxisData('));
  assert.ok(src.includes('JSON.stringify(axisPayload[axisId] ?? null, null, 2)'));
});

test('studio_shell.js mounts and updates renderFourAxisPanel on /story-map and strips it on /world', () => {
  const shellSrc = readFileSync(resolve(ROOT, 'src/ui/static/studio_shell.js'), 'utf8');
  assert.ok(shellSrc.includes('renderFourAxisPanel'), 'studio_shell.js must import and use renderFourAxisPanel');
  assert.ok(shellSrc.includes('loadFourAxisData'), 'studio_shell.js must import and call loadFourAxisData');
  assert.ok(
    shellSrc.includes("document.getElementById('smv-four-axis-panel')"),
    'studio_shell.js must replace #smv-four-axis-panel on rerender',
  );
  assert.ok(
    shellSrc.includes('renderFourAxisPanel(storyVizState, rerenderViz, axisOpts)'),
    'studio_shell.js must append renderFourAxisPanel into story-map panel',
  );
  assert.ok(
    shellSrc.includes("'smv-four-axis-panel'"),
    'studio_shell.js must reference smv-four-axis-panel in /world strip list',
  );
});

test('repo guards: dependencies {}, line width <= 140, server <= 1180 lines', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});

  for (const rel of [
    'src/core/story_four_axis.mjs',
    'src/core/three_stream_runtime.mjs',
    'src/ui/routes/story_axis_routes.mjs',
  ]) {
    const lines = readFileSync(resolve(ROOT, rel), 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} length ${line.length} > 140`);
    });
  }

  const serverLines = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(/\r?\n/).length;
  assert.ok(serverLines <= 1180, `server line count ${serverLines} exceeds 1180`);
});

test('four-axis node labels match full source fact/shot text without truncation', () => {
  const kv = makeKv();
  const causality = projectAxisView(kv, 'world_causality', { viewer: 'author' });
  const shotOrder = projectAxisView(kv, 'shot_order', { viewer: 'author' });
  const audience = projectAxisView(kv, 'audience_view', { viewer: 'author' });

  const factsById = new Map(causality.world_causality.facts.map((f) => [f.id, f]));
  assert.ok(factsById.size > 0, 'world_causality must expose source facts');

  // Every world_causality layout node label must equal full source fact.text strictly.
  for (const node of causality.layout.nodes) {
    const fact = factsById.get(node.id);
    assert.ok(fact, `missing source fact for ${node.id}`);
    assert.equal(node.label, fact.text || fact.id, `world_causality node ${node.id} label truncated`);
  }

  // Every shot_order shot.label and layout node label must equal full source fact.text strictly.
  for (const shot of shotOrder.shot_order.shots) {
    const fact = factsById.get(shot.factId);
    assert.ok(fact, `missing source fact for shot ${shot.id}`);
    assert.equal(shot.label, fact.text, `shot_order shot ${shot.id} label truncated`);
    const node = shotOrder.layout.nodes.find((n) => n.id === shot.id);
    assert.ok(node, `missing layout node for ${shot.id}`);
    assert.equal(node.label, fact.text, `shot_order node ${shot.id} label truncated`);
  }

  // Every audience_view fact layout node label must equal full source fact.text strictly.
  for (const fact of audience.audience_view.visibleFacts) {
    const node = audience.layout.nodes.find((n) => n.id === fact.id);
    assert.ok(node, `missing audience_view layout node for ${fact.id}`);
    assert.equal(node.label, fact.text || fact.id, `audience_view node ${fact.id} label truncated`);
  }

  // Structural guard: no display text slicing (.slice(0, 2x/3x)) remains in story_four_axis.mjs.
  // Only planId.slice(0, 16) for commandId generation is allowed (non-display identifier).
  const src = readFileSync(resolve(ROOT, 'src/core/story_four_axis.mjs'), 'utf8');
  assert.equal(/\.text\.(slice|substring|substr)\(/.test(src), false, 'must not slice fact.text');
  assert.equal(/\.label\.(slice|substring|substr)\(/.test(src), false, 'must not slice label');
  assert.equal(/\.slice\(\s*0\s*,\s*(2\d|3\d)\s*\)/.test(src), false, 'must not hard-slice display text to 20-39 chars');
});

test('wrapLabelToLines enforces CJK kinsoku without orphaned leading closing punctuation', async () => {
  const { wrapLabelToLines, LINE_START_FORBIDDEN } = await import('../src/ui/static/story_map_viz.js');
  const sample = '今夜风花节摊位税收争议升级，商贸行会不满临时夜巡戒严动议。';
  for (const width of [66, 88, 110, 132, 160, 220, 280, 320]) {
    const lines = wrapLabelToLines(sample, width, 11);
    assert.equal(lines.join(''), sample, `width=${width} must preserve full text`);
    for (let i = 1; i < lines.length; i += 1) {
      const first = Array.from(lines[i])[0] || '';
      assert.equal(
        LINE_START_FORBIDDEN.has(first),
        false,
        `width=${width} line ${i} starts with forbidden punctuation: ${JSON.stringify(lines)}`,
      );
    }
  }
  // Regression case matching shot_order node 1 where trailing "。" used to wrap alone onto line 3.
  const narrow = wrapLabelToLines('风花节序幕，骑士团长正在核对今夜防务命令。', 126, 11);
  assert.equal(narrow.join(''), '风花节序幕，骑士团长正在核对今夜防务命令。');
  for (let i = 1; i < narrow.length; i += 1) {
    assert.equal(LINE_START_FORBIDDEN.has(Array.from(narrow[i])[0] || ''), false);
  }
});
