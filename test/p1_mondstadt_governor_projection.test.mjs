import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createMondstadtWorldpack } from '../src/scenarios/mondstadt.mjs';
import {
  createEventWorld, registerEntity, tickWorld, applyPlayerIntervention,
} from '../src/core/event_kernel.mjs';
import { runLogicPipeline } from '../src/core/logic_port.mjs';
import {
  projectGovernorPlane, traceConcept, previewIntervention,
  applyParamIntervention, applyConceptLensSet,
} from '../src/core/governor_projection.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function buildMondstadtState() {
  const pack = createMondstadtWorldpack();
  let world = createEventWorld({ worldId: pack.worldId, rules: pack.rules });
  for (const ent of pack.entities) world = registerEntity(world, ent).world;
  const paramsByEntity = {};
  for (const [k, v] of Object.entries(pack.logicParams)) {
    paramsByEntity[k] = {
      philosophy: { ...v.philosophy }, affectWeights: { ...v.affectWeights },
      thresholds: { ...v.thresholds }, rules: { ...v.rules },
    };
  }
  return { world, paramsByEntity };
}

const runMondstadtCli = (args, lines) => new Promise((done, reject) => {
  const child = spawn(process.execPath, ['src/cli/mondstadt_play.mjs', ...args], { cwd: ROOT });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { err += d.toString('utf8'); });
  child.stdin.on('error', () => {});
  child.on('error', reject);
  child.on('close', (code) => done({ code, out, err }));
  if (lines.length > 0) child.stdin.write(lines.join('\n') + '\n');
  child.stdin.end();
});

test('GOV-Z1 parameter perturbation + bidirectional Lens round-trip + fold recomputation', () => {
  const { world, paramsByEntity } = buildMondstadtState();
  const plane0 = projectGovernorPlane({ world, paramsByEntity });
  assert.equal(plane0.ok, true);
  assert.ok(plane0.concepts.contentionHeat.computable);
  assert.ok(plane0.concepts.authorityMargin.computable);
  assert.ok(plane0.concepts.relationalTension.computable);
  assert.ok(plane0.concepts.bottleneckRule.computable);

  // Anti-black-box drill-down: trace formula recomputation MUST equal displayed concept value
  for (const id of ['contentionHeat', 'authorityMargin', 'relationalTension', 'bottleneckRule']) {
    const tr = traceConcept(plane0, id);
    assert.equal(tr.ok, true, `trace ${id} must succeed`);
    assert.ok(tr.formula && Array.isArray(tr.deps) && tr.deps.length > 0);
    assert.equal(tr.recomputedValue, plane0.concepts[id].value, `${id} trace must match plane value`);
  }

  // Preview must NOT mutate original paramsByEntity
  const prev = previewIntervention({
    world, paramsByEntity, targetEntityId: 'venti',
    paramPath: 'thresholds.claimMinScore', newValue: 99,
  });
  assert.equal(prev.ok, true);
  assert.equal(paramsByEntity.venti.thresholds.claimMinScore, 35, 'preview must not mutate P');
  assert.notEqual(
    prev.after.concepts.contentionHeat.value,
    prev.before.concepts.contentionHeat.value,
    'perturbing venti claimMinScore to 99 must change contentionHeat',
  );

  // Direct P tuning -> live re-projection changes concept
  const tuned = applyParamIntervention({
    paramsByEntity, targetEntityId: 'venti',
    paramPath: 'thresholds.claimMinScore', newValue: 99,
  });
  assert.equal(tuned.ok, true);
  assert.notEqual(tuned.configHashBefore, tuned.configHashAfter);
  const plane1 = projectGovernorPlane({ world, paramsByEntity: tuned.paramsByEntity });
  assert.notEqual(
    plane1.concepts.contentionHeat.value,
    plane0.concepts.contentionHeat.value,
    'tuning P must live re-project concept',
  );

  // Bidirectional Lens.set: tuning at concept layer writes back to P and updates re-projected concept
  const lensRes = applyConceptLensSet({
    world, paramsByEntity, conceptId: 'contentionHeat', targetDelta: -1,
  });
  assert.equal(lensRes.ok, true);
  assert.ok(lensRes.writtenPaths.length >= 1, 'Lens.set must write back to underlying P');
  assert.notEqual(
    lensRes.nextPlane.concepts.contentionHeat.value,
    plane0.concepts.contentionHeat.value,
    'Lens.set must change projected concept value',
  );
});

test('GOV-Z2 broken projection link must fail closed (uncomputable), never fake normal labels', () => {
  const { world, paramsByEntity } = buildMondstadtState();
  const broken = projectGovernorPlane({
    world, paramsByEntity, formulas: { contentionHeat: null },
  });
  assert.equal(broken.concepts.contentionHeat.computable, false);
  assert.equal(broken.concepts.contentionHeat.code, 'PROJECTION_LINK_BROKEN');
  assert.equal(broken.concepts.contentionHeat.tier, 'UNCOMPUTABLE');

  const missingParams = projectGovernorPlane({ world, paramsByEntity: {} });
  assert.equal(missingParams.concepts.contentionHeat.computable, false);
  assert.equal(missingParams.concepts.contentionHeat.code, 'PROJECTION_LINK_BROKEN');
});

test('GOV-Z3 decoupled Prop A (boundary) vs Prop B (inner growth), zero combined score', () => {
  const { world, paramsByEntity } = buildMondstadtState();
  const decide = ({ entity, world: w, params }) =>
    runLogicPipeline({ state: entity.state, context: { zone: entity.zone, worldTick: w.tick }, params });
  const t1 = tickWorld(world, { decide, paramsByEntity });
  const p1 = projectGovernorPlane({ world: t1.world, paramsByEntity, lastTickResult: t1 });
  assert.equal(p1.score, undefined, 'must never merge Prop A and Prop B into a single score');
  assert.ok(p1.propA.boundaryHits >= 1, 'tick 1 Mondstadt collisions register in Prop A');

  // Vouch + tick 2 resolves contention & grows autonomous paths (Prop B)
  const v = applyPlayerIntervention(t1.world, {
    kind: 'VOUCH', targetEntityId: 'diluc', resourceKey: 'res:angel_share_stage',
  });
  assert.equal(v.ok, true);
  const t2 = tickWorld(v.world, { decide, paramsByEntity });
  const p2 = projectGovernorPlane({
    world: t2.world, paramsByEntity, lastTickResult: t2, prevPlane: p1,
  });
  assert.equal(p2.propB.growing, true, 'real autonomy/resolution delta registers in Prop B');
  assert.ok(p2.propB.independentGrowth >= 1);
});

test('GOV-Z4 Mondstadt CLI cockpit: --help, why, preview, set, vouch, tick, restart, finite ending', async () => {
  const help = await runMondstadtCli(['--help'], []);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /--help/);
  assert.match(help.out, /why/);
  assert.match(help.out, /preview/);
  assert.match(help.out, /set/);

  const play = await runMondstadtCli(['--max-ticks', '2'], [
    'why contentionHeat',
    'preview venti thresholds.claimMinScore 99',
    'set venti thresholds.claimMinScore 99',
    'tick',
    'tick',
    'q',
  ]);
  assert.equal(play.code, 0, play.err);
  assert.ok(play.out.includes('蒙德'), 'Mondstadt world header shown');
  assert.ok(play.out.includes('资源争用烈度'), 'intuitive Governor concept shown');
  assert.ok(play.out.includes('【下钻溯源】'), 'why command drills down to formula and params');
  assert.ok(play.out.includes('【调参预演】'), 'preview command shows before/after projection');
  assert.ok(play.out.includes('【实时重投影】'), 'set command live re-projects');
  assert.ok(play.out.includes('【边界纠偏(A)】'), 'Prop A shown separately');
  assert.ok(play.out.includes('【自由内生长(B)】'), 'Prop B shown separately');
  assert.ok(play.out.includes('【终局】'), 'finite max-ticks ending triggers cleanly');
});

test('GOV-Z5 anti-fake V1/V2/V3: frozen world never fabricates growth; faults != boundaryHits', () => {
  const { world, paramsByEntity } = buildMondstadtState();
  const p0 = projectGovernorPlane({ world, paramsByEntity });
  assert.equal(p0.propA.observable, false, 'no lastTickResult -> propA not observable');
  assert.equal(p0.propB.growing, null, 'initial plane without baseline has growing=null');
  assert.equal(p0.propB.independentGrowth, 0);

  const decide = ({ entity, world: w, params }) =>
    runLogicPipeline({ state: entity.state, context: { zone: entity.zone, worldTick: w.tick }, params });
  const t1 = tickWorld(world, { decide, paramsByEntity });
  const p1 = projectGovernorPlane({ world: t1.world, paramsByEntity, lastTickResult: t1 });
  assert.equal(p1.propA.observable, true);
  assert.equal(p1.propB.growing, null, 'tick 1 without prevPlane has growing=null');

  // Frozen world (no new tick result) must NEVER fabricate growth even with prevPlane
  const frozen = projectGovernorPlane({ world: t1.world, paramsByEntity, prevPlane: p1 });
  assert.equal(frozen.propA.observable, false);
  assert.equal(frozen.propB.growing, null);
  assert.equal(frozen.propB.independentGrowth, 0);

  // Broken projection link registers in projectionFaults, NOT boundaryHits
  const broken = projectGovernorPlane({
    world: t1.world, paramsByEntity, formulas: { contentionHeat: null },
    lastTickResult: { collisions: [], tick: 1 },
  });
  assert.ok(broken.propA.projectionFaults >= 1);
  assert.equal(broken.propA.boundaryHits, 0);

  const prev = previewIntervention({
    world, paramsByEntity, targetEntityId: 'diluc',
    paramPath: 'thresholds.claimMinScore', newValue: 99,
  });
  assert.equal(prev.previewOnly, true);
});
