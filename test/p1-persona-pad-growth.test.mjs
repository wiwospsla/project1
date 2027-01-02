import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERSONA_DIMS,
  DEFAULT_PERSONA,
  PERSONA_ACTIONS,
  PERSONA_MAX_VERSIONS,
  PERSONA_RECEIPT_SCHEMA,
  createPad,
  padDecay,
  appraiseEvent,
  decide,
  recordPersonaVersion,
  listPersonaVersions,
  getPersonaVersion,
  diffPersonaVersions,
  resolvePersona,
  planPersonaGrowth,
  applyPersonaGrowth,
} from '../src/core/persona_growth.mjs';
import { createDefaultOcGraph } from '../src/core/oc_mind_blueprints.mjs';
import { handlePersona } from '../src/ui/routes/gallery_routes.mjs';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function stripPersona(g) {
  const out = {};
  for (const [k, v] of Object.entries(g || {})) {
    if (k === 'persona') continue;
    out[k] = v;
  }
  return out;
}

test('PERSONA_DIMS, DEFAULT_PERSONA, createPad clamp & freeze', () => {
  assert.deepEqual(PERSONA_DIMS, [
    'openness',
    'conscientiousness',
    'extraversion',
    'agreeableness',
    'neuroticism',
  ]);
  assert.equal(Object.isFrozen(PERSONA_DIMS), true);
  assert.equal(Object.isFrozen(DEFAULT_PERSONA), true);
  assert.deepEqual(createPad({ pleasure: 2.5, arousal: -3, dominance: 0.4 }), {
    pleasure: 1,
    arousal: -1,
    dominance: 0.4,
  });
});

test('padDecay and appraiseEvent are deterministic and persona-sensitive', () => {
  const pad = createPad({ pleasure: -0.8, arousal: 0.7, dominance: -0.4 });
  const d1 = padDecay(pad, 3);
  const d2 = padDecay(pad, 3);
  assert.deepEqual(d1, d2);
  assert.ok(d1.pleasure > pad.pleasure && d1.pleasure < 0);
  assert.ok(d1.arousal < pad.arousal && d1.arousal > 0);
  assert.ok(d1.dominance > pad.dominance && d1.dominance < 0);
  assert.deepEqual(padDecay(pad, 0), pad);

  const highN = {
    personaId: 'anxious',
    openness: 0.4,
    conscientiousness: 0.4,
    extraversion: 0.2,
    agreeableness: 0.5,
    neuroticism: 0.92,
  };
  const lowN = {
    personaId: 'calm',
    openness: 0.6,
    conscientiousness: 0.7,
    extraversion: 0.85,
    agreeableness: 0.6,
    neuroticism: 0.12,
  };
  const negEvent = { kind: 'betrayal', valence: -0.8, intensity: 0.8, target: 'ally', agency: 'other' };
  const a1 = appraiseEvent(highN, createPad(), negEvent);
  const a2 = appraiseEvent(highN, createPad(), negEvent);
  assert.deepEqual(a1, a2);
  const aLow = appraiseEvent(lowN, createPad(), negEvent);
  assert.equal(a1.ok, true);
  assert.equal(aLow.ok, true);
  assert.ok(
    a1.delta.pleasure < aLow.delta.pleasure,
    `high neuroticism (${a1.delta.pleasure}) should drop pleasure more than low (${aLow.delta.pleasure})`,
  );

  const posEvent = { kind: 'praise', valence: 0.8, intensity: 0.7, target: 'self', agency: 'other' };
  const posHighE = appraiseEvent(lowN, createPad(), posEvent);
  const posLowE = appraiseEvent(highN, createPad(), posEvent);
  assert.ok(
    posHighE.delta.arousal > posLowE.delta.arousal,
    `high extraversion (${posHighE.delta.arousal}) should raise arousal more than low (${posLowE.delta.arousal})`,
  );
});

test('same situation drives different actions and breakdown scores for distinct personas/PAD', () => {
  const situation = { threat: 0.6, stake: 0.6 };
  const boldPersona = {
    personaId: 'bold',
    openness: 0.6,
    conscientiousness: 0.5,
    extraversion: 0.85,
    agreeableness: 0.15,
    neuroticism: 0.15,
  };
  const fearfulPersona = {
    personaId: 'fearful',
    openness: 0.3,
    conscientiousness: 0.5,
    extraversion: 0.15,
    agreeableness: 0.6,
    neuroticism: 0.92,
  };
  const boldPad = createPad({ pleasure: -0.2, arousal: 0.6, dominance: 0.7 });
  const fearfulPad = createPad({ pleasure: -0.6, arousal: 0.4, dominance: -0.7 });

  const dBold = decide(boldPersona, boldPad, situation);
  const dFear = decide(fearfulPersona, fearfulPad, situation);

  assert.equal(dBold.ok, true);
  assert.equal(dFear.ok, true);
  assert.ok(PERSONA_ACTIONS.includes(dBold.action));
  assert.ok(PERSONA_ACTIONS.includes(dFear.action));
  assert.notEqual(dBold.action, dFear.action);
  assert.equal(dBold.action, 'confront');
  assert.equal(dFear.action, 'avoid');

  const boldConfront = dBold.breakdown.find((b) => b.action === 'confront');
  const fearConfront = dFear.breakdown.find((b) => b.action === 'confront');
  const boldAvoid = dBold.breakdown.find((b) => b.action === 'avoid');
  const fearAvoid = dFear.breakdown.find((b) => b.action === 'avoid');
  assert.ok(boldConfront.score > fearConfront.score);
  assert.ok(fearAvoid.score > boldAvoid.score);
  assert.notEqual(boldConfront.terms.dominance, fearConfront.terms.dominance);
  assert.notEqual(boldAvoid.terms.neuroticism, fearAvoid.terms.neuroticism);
});

test('persona versions can be recorded, listed newest-first, retrieved, diffed, and capped', () => {
  const base = createDefaultOcGraph('dsmp_s2');
  const dims1 = { openness: 0.4, conscientiousness: 0.5, extraversion: 0.3, agreeableness: 0.4, neuroticism: 0.6 };
  const dims2 = { openness: 0.7, conscientiousness: 0.6, extraversion: 0.5, agreeableness: 0.5, neuroticism: 0.3 };

  const r1 = recordPersonaVersion(base, {
    actorId: 'techno',
    dims: dims1,
    pad: { pleasure: -0.2, arousal: 0.1, dominance: 0.3 },
    tick: 1,
    reason: 'v1',
  });
  const snap1 = clone(r1.version);
  const r2 = recordPersonaVersion(r1.graph, {
    actorId: 'techno',
    dims: dims2,
    pad: { pleasure: 0.4, arousal: 0.3, dominance: 0.6 },
    tick: 4,
    reason: 'v2',
  });

  const list = listPersonaVersions(r2.graph);
  assert.equal(list.length, 2);
  assert.equal(list[0].versionId, r2.versionId);
  assert.equal(list[1].versionId, r1.versionId);

  const got1 = getPersonaVersion(r2.graph, r1.versionId);
  assert.deepEqual(got1, snap1);

  const diff = diffPersonaVersions(r2.graph, r1.versionId, r2.versionId);
  assert.equal(diff.ok, true);
  assert.equal(diff.dims.openness, 0.3);
  assert.equal(diff.dims.neuroticism, -0.3);
  assert.equal(diff.tickDelta, 3);
  assert.equal(diff.padBaseline.pleasure, 0.6);

  // Eviction cap: recording PERSONA_MAX_VERSIONS + 5 retains newest 50 only.
  let g = base;
  const ids = [];
  for (let i = 0; i < PERSONA_MAX_VERSIONS + 5; i += 1) {
    const rec = recordPersonaVersion(g, { actorId: 'techno', tick: i, reason: `step_${i}` });
    g = rec.graph;
    ids.push(rec.versionId);
  }
  const capped = listPersonaVersions(g);
  assert.equal(capped.length, PERSONA_MAX_VERSIONS);
  assert.equal(capped[0].versionId, ids[ids.length - 1]);
  assert.equal(getPersonaVersion(g, ids[0]), null);
});

test('resolve is read-only, plan does not mutate, apply only edits persona, replay is idempotent', () => {
  const graph = createDefaultOcGraph('dsmp_s2');
  const originalSnapshot = clone(graph);
  const originalNoPersona = stripPersona(originalSnapshot);

  const resolved = resolvePersona(graph, { actorId: 'techno' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.degraded, true);
  assert.deepEqual(graph, originalSnapshot);

  const badPlan = planPersonaGrowth(graph, { actorId: 'missing_actor', event: { kind: 'praise' } });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.code, 'PERSONA_INVALID');
  const badEventPlan = planPersonaGrowth(graph, { actorId: 'techno', event: { kind: 'not_a_kind' } });
  assert.equal(badEventPlan.ok, false);
  assert.equal(badEventPlan.code, 'PERSONA_INVALID');

  const planned = planPersonaGrowth(graph, {
    actorId: 'techno',
    event: { kind: 'conflict', valence: -0.7, intensity: 0.75, target: 'council', agency: 'other' },
    dtTicks: 2,
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.writeOccurred, false);
  assert.deepEqual(graph, originalSnapshot);

  const applied = applyPersonaGrowth(graph, planned, { commandId: 'cmd_persona_1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.receipt.schema, PERSONA_RECEIPT_SCHEMA);
  assert.equal(applied.receipt.action, 'persona_growth');
  assert.equal(applied.receipt.commandId, 'cmd_persona_1');
  assert.equal(applied.receipt.planId, planned.planId);
  assert.equal(applied.receipt.versionId, planned.plan.versionId);
  assert.deepEqual(graph, originalSnapshot);
  assert.deepEqual(stripPersona(applied.graph), originalNoPersona);
  assert.equal(listPersonaVersions(applied.graph).length, 1);

  const replayed = applyPersonaGrowth(applied.graph, planned, { commandId: 'cmd_persona_1' });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.receipt, applied.receipt);
  assert.equal(listPersonaVersions(replayed.graph).length, 1);
  assert.deepEqual(stripPersona(replayed.graph), originalNoPersona);
});

test('legacy graph without persona degrades cleanly without crashing or corrupting fields', () => {
  const legacyGraph = {
    preset: 'legacy',
    tick: 7,
    extraMeta: { note: 'keep-me' },
    nodes: [{ id: 'n1', kind: 'oc', label: 'Legacy OC', metrics: { pressure: 20 } }],
    edges: [],
  };
  const before = clone(legacyGraph);

  const res = resolvePersona(legacyGraph, { actorId: 'n1' });
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.equal(res.persona.openness, DEFAULT_PERSONA.openness);
  assert.equal(res.persona.neuroticism, DEFAULT_PERSONA.neuroticism);
  assert.deepEqual(res.pad, { pleasure: 0, arousal: 0, dominance: 0 });
  assert.deepEqual(legacyGraph, before);

  const applied = applyPersonaGrowth(legacyGraph, {
    actorId: 'n1',
    event: { kind: 'gift', valence: 0.6, intensity: 0.5, agency: 'other' },
    dtTicks: 1,
  }, { commandId: 'cmd_legacy_1' });
  assert.equal(applied.ok, true);
  assert.deepEqual(stripPersona(applied.graph), before);
  const afterRes = resolvePersona(applied.graph, { actorId: 'n1' });
  assert.equal(afterRes.ok, true);
  assert.equal(afterRes.degraded, undefined);
});

test('thin /api/oc/persona routes delegate to resolve/plan/apply with kv persistence', async () => {
  const kv = new Map();
  kv.set('oc_mind_graph_state', createDefaultOcGraph('dsmp_s2'));
  const makeCtx = () => {
    let last = null;
    return {
      getLast: () => last,
      getKv: (k) => kv.get(k),
      setKv: (k, v) => kv.set(k, v),
      readBody: async (req) => req.body || {},
      sendJson: (_res, status, data) => {
        last = { status, data };
        return last;
      },
    };
  };

  const ctx1 = makeCtx();
  await handlePersona({
    method: 'GET',
    pathname: '/api/oc/persona',
    request: { url: '/api/oc/persona?actorId=techno' },
    response: {},
    ctx: ctx1,
  });
  assert.equal(ctx1.getLast().status, 200);
  assert.equal(ctx1.getLast().data.degraded, true);

  const ctx2 = makeCtx();
  await handlePersona({
    method: 'POST',
    pathname: '/api/oc/persona/plan',
    request: { url: '/api/oc/persona/plan', body: { actorId: 'techno', event: { kind: 'praise', intensity: 0.6 }, dtTicks: 1 } },
    response: {},
    ctx: ctx2,
  });
  assert.equal(ctx2.getLast().status, 200);
  const planResp = ctx2.getLast().data;
  assert.equal(planResp.writeOccurred, false);

  const ctx3 = makeCtx();
  await handlePersona({
    method: 'POST',
    pathname: '/api/oc/persona/apply',
    request: {
      url: '/api/oc/persona/apply',
      body: { planId: planResp.planId, plan: planResp.plan, commandId: 'http_cmd_1' },
    },
    response: {},
    ctx: ctx3,
  });
  assert.equal(ctx3.getLast().status, 200);
  assert.equal(ctx3.getLast().data.replayed, false);
  assert.equal(ctx3.getLast().data.receipt.action, 'persona_growth');

  const ctx4 = makeCtx();
  await handlePersona({
    method: 'POST',
    pathname: '/api/oc/persona/apply',
    request: {
      url: '/api/oc/persona/apply',
      body: { planId: planResp.planId, plan: planResp.plan, commandId: 'http_cmd_1' },
    },
    response: {},
    ctx: ctx4,
  });
  assert.equal(ctx4.getLast().status, 200);
  assert.equal(ctx4.getLast().data.replayed, true);
});
