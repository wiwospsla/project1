import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Y,
  SYNC_SCHEMA,
  SYNC_RECEIPT_SCHEMA,
  SYNC_ACTION,
  isYjsReady,
  createSyncSession,
  mergeConcurrent,
  planSyncApply,
  applySyncApply,
} from '../src/core/studio_sync.mjs';
import { handleStudioRoute } from '../src/ui/routes/studio_routes.mjs';

const makeMockCtx = (initialState = {}) => {
  const kv = new Map();
  if (Object.keys(initialState).length > 0) {
    kv.set('unified_studio_state', structuredClone(initialState));
  }
  return {
    kv,
    db: {
      prepare() {
        return {
          run(key, val) {
            kv.set(key, JSON.parse(val));
          },
        };
      },
    },
    getKv(key, fallback = null) {
      return kv.has(key) ? structuredClone(kv.get(key)) : fallback;
    },
    setKv(key, value) {
      kv.set(key, structuredClone(value));
    },
    transaction(fn) {
      return fn();
    },
    getOcGraph() {
      return { nodes: [], edges: [] };
    },
    async readBody(req) {
      return req.body;
    },
    sendJson(res, status, payload) {
      res.status = status;
      res.payload = payload;
    },
  };
};

test('yjs vendor runtime is real and usable via ESM import', () => {
  assert.equal(typeof Y.Doc, 'function');
  assert.equal(typeof Y.encodeStateAsUpdate, 'function');
  assert.equal(isYjsReady(), true);
  const doc = new Y.Doc();
  doc.getMap('studio').set('notes', 'hello');
  const update = Y.encodeStateAsUpdate(doc);
  assert.ok(update instanceof Uint8Array);
  assert.ok(update.byteLength > 0);
});

test('two windows editing same field concurrently preserve both values in conflicts and keep distinct fields', () => {
  const base = {
    studioRev: 3,
    notes: 'initial',
    stageLayout: { mode: 'split' },
    stylePacks: ['default'],
    actors: [{ id: 'a1', name: 'Alice' }],
  };
  const winA = createSyncSession(base, { clientId: 'window-A' });
  const winB = createSyncSession(base, { clientId: 'window-B' });

  // Concurrent edits on the same field without knowing each other
  winA.applyLocal({ key: 'notes', value: 'A值' });
  winB.applyLocal({ key: 'notes', value: 'B值' });

  // Concurrent edits on distinct fields
  winA.applyLocal({ key: 'stageLayout', value: { mode: 'grid', cols: 2 } });
  winB.applyLocal({ key: 'stylePacks', value: ['default', 'noir'] });

  const updA = winA.encodeUpdate();
  const updB = winB.encodeUpdate();

  const resA = mergeConcurrent(winA, updB);
  const resB = mergeConcurrent(winB, updA);

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.schema, SYNC_SCHEMA);

  // Deterministic convergence: both sessions resolve to identical state
  assert.deepEqual(resA.state, resB.state);
  assert.equal(resA.state.notes, resB.state.notes);
  assert.ok(resA.state.notes === 'A值' || resA.state.notes === 'B值');

  // Distinct fields from both sides are preserved
  assert.deepEqual(resA.state.stageLayout, { mode: 'grid', cols: 2 });
  assert.deepEqual(resA.state.stylePacks, ['default', 'noir']);
  assert.deepEqual(resA.state.actors, [{ id: 'a1', name: 'Alice' }]);

  // Conflict log retains BOTH sides' values for 'notes'
  const notesConflictA = resA.conflicts.find((c) => c.key === 'notes');
  const notesConflictB = resB.conflicts.find((c) => c.key === 'notes');
  assert.ok(notesConflictA, 'window A must record conflict on notes');
  assert.ok(notesConflictB, 'window B must record conflict on notes');
  const valsA = notesConflictA.values.map((v) => v.value).sort();
  assert.deepEqual(valsA, ['A值', 'B值']);
  assert.ok(resA.mergedKeys.includes('notes'));
  assert.ok(resA.mergedKeys.includes('stylePacks'));
});

test('offline edits replay and catch up all 3 updates on reconnect', () => {
  const base = {
    studioRev: 1,
    notes: 'base',
    stageLayout: { mode: 'default' },
    stylePacks: ['pack0'],
    tick: 5,
  };
  const winA = createSyncSession(base, { clientId: 'window-A' });
  const winB = createSyncSession(base, { clientId: 'window-B' });

  // Window B goes offline and records 3 incremental updates
  const sv0 = winB.encodeStateVector();
  winB.applyLocal({ key: 'notes', value: 'offline-1' });
  const u1 = winB.encodeUpdate(sv0);

  const sv1 = winB.encodeStateVector();
  winB.applyLocal({ key: 'stageLayout', value: { mode: 'cinema' } });
  const u2 = winB.encodeUpdate(sv1);

  const sv2 = winB.encodeStateVector();
  winB.applyLocal({ key: 'stylePacks', value: ['pack0', 'pack1'] });
  const u3 = winB.encodeUpdate(sv2);

  // Reconnect: apply all 3 cached updates to A
  winA.applyRemote(u1);
  winA.applyRemote(u2);
  winA.applyRemote(u3);

  const merged = winA.toState();
  assert.equal(merged.notes, 'offline-1');
  assert.deepEqual(merged.stageLayout, { mode: 'cinema' });
  assert.deepEqual(merged.stylePacks, ['pack0', 'pack1']);
  assert.equal(merged.tick, 5);
  assert.equal(merged.studioRev, 1);
  assert.equal(winA.conflicts().length, 0);
});

test('invalid sync update falls back to local without losing data', () => {
  const original = {
    studioRev: 4,
    notes: 'keep-me',
    actors: [{ id: 'a1', name: 'Hero' }],
    stageLayout: { mode: 'focus' },
  };
  const localApplied = { key: 'notes', value: 'local-saved' };

  // Corrupted binary update
  const badBytes = new Uint8Array([255, 255, 255]);
  const planBad = planSyncApply(original, { update: badBytes, commandId: 'cmd-bad-1' });
  assert.equal(planBad.ok, false);
  assert.equal(planBad.code, 'SYNC_UPDATE_INVALID');
  assert.equal(planBad.fallbackLocal, true);
  assert.equal(planBad.degraded, true);

  const resBad = applySyncApply(original, planBad, { commandId: 'cmd-bad-1', localApplied });
  assert.equal(resBad.ok, false);
  assert.equal(resBad.code, 'SYNC_UPDATE_INVALID');
  assert.equal(resBad.fallbackLocal, true);
  assert.equal(resBad.degraded, true);
  assert.deepEqual(resBad.localApplied, localApplied);
  assert.equal(resBad.state.notes, 'local-saved');
  assert.deepEqual(resBad.state.actors, original.actors);
  assert.deepEqual(resBad.state.stageLayout, original.stageLayout);
  assert.equal(resBad.receipt.schema, SYNC_RECEIPT_SCHEMA);
  assert.equal(resBad.receipt.action, SYNC_ACTION);
  assert.equal(resBad.receipt.degraded, true);

  // Non-Uint8Array update
  const planNonBin = planSyncApply(original, { update: 'not-bytes', commandId: 'cmd-bad-2' });
  assert.equal(planNonBin.ok, false);
  const resNonBin = applySyncApply(original, planNonBin, { commandId: 'cmd-bad-2' });
  assert.equal(resNonBin.ok, false);
  assert.equal(resNonBin.code, 'SYNC_UPDATE_INVALID');
  assert.equal(resNonBin.fallbackLocal, true);
  assert.deepEqual(resNonBin.state, original);
});

test('planSyncApply and applySyncApply are idempotent for same commandId', () => {
  const base = { studioRev: 2, notes: 'start', stylePacks: ['base'] };
  const remote = createSyncSession(base, { clientId: 'window-R' });
  remote.applyLocal({ key: 'notes', value: 'remote-update' });
  const update = remote.encodeUpdate();

  const plan1 = planSyncApply(base, { update, commandId: 'cmd-idem-1' });
  assert.equal(plan1.ok, true);
  assert.equal(plan1.replayed, false);
  const applied1 = applySyncApply(base, plan1, { commandId: 'cmd-idem-1' });
  assert.equal(applied1.ok, true);
  assert.equal(applied1.replayed, false);
  assert.equal(applied1.state.notes, 'remote-update');
  assert.equal(applied1.receipt.schema, SYNC_RECEIPT_SCHEMA);
  assert.equal(applied1.receipt.action, SYNC_ACTION);
  assert.equal(applied1.receipt.commandId, 'cmd-idem-1');
  assert.equal(applied1.receipt.planId, plan1.planId);
  assert.equal(applied1.receipt.degraded, false);

  const receipts = { 'cmd-idem-1': applied1.receipt };
  const plan2 = planSyncApply(applied1.state, { update, commandId: 'cmd-idem-1', receipts });
  assert.equal(plan2.ok, true);
  assert.equal(plan2.replayed, true);
  const applied2 = applySyncApply(applied1.state, plan2, { commandId: 'cmd-idem-1', receipts });
  assert.equal(applied2.ok, true);
  assert.equal(applied2.replayed, true);
  assert.deepEqual(applied2.receipt, applied1.receipt);
});

test('studio sync routes GET /doc and POST /update persist via unified_studio_state and replay idempotently', async () => {
  const base = { studioRev: 5, notes: 'srv-init', stylePacks: ['s0'], actors: [] };
  const ctx = makeMockCtx(base);

  const getRes = {};
  const handledGet = await handleStudioRoute({
    method: 'GET',
    pathname: '/api/studio/sync/doc',
    request: {},
    response: getRes,
    ctx,
  });
  assert.equal(handledGet, true);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.payload.ok, true);
  assert.equal(getRes.payload.schema, SYNC_SCHEMA);
  assert.equal(typeof getRes.payload.stateVectorBase64, 'string');
  assert.equal(typeof getRes.payload.updateBase64, 'string');
  assert.equal(typeof getRes.payload.clientId, 'string');
  assert.equal(getRes.payload.studioRev, 5);

  const clientSession = createSyncSession(base, { clientId: getRes.payload.clientId });
  clientSession.applyLocal({ key: 'notes', value: 'from-window-2' });
  const updateBase64 = Buffer.from(clientSession.encodeUpdate()).toString('base64');

  const postRes1 = {};
  await handleStudioRoute({
    method: 'POST',
    pathname: '/api/studio/sync/update',
    request: { body: { updateBase64, commandId: 'sync-route-cmd-1' } },
    response: postRes1,
    ctx,
  });
  assert.equal(postRes1.status, 200);
  assert.equal(postRes1.payload.ok, true);
  assert.equal(postRes1.payload.replayed, false);
  assert.equal(postRes1.payload.studioRev, 6);
  assert.equal(postRes1.payload.receipt.schema, SYNC_RECEIPT_SCHEMA);
  assert.equal(postRes1.payload.receipt.action, SYNC_ACTION);
  assert.equal(ctx.getKv('unified_studio_state').notes, 'from-window-2');
  assert.equal(ctx.getKv('unified_studio_state').studioRev, 6);

  // Idempotent replay with same commandId
  const postRes2 = {};
  await handleStudioRoute({
    method: 'POST',
    pathname: '/api/studio/sync/update',
    request: { body: { updateBase64, commandId: 'sync-route-cmd-1' } },
    response: postRes2,
    ctx,
  });
  assert.equal(postRes2.status, 200);
  assert.equal(postRes2.payload.ok, true);
  assert.equal(postRes2.payload.replayed, true);
  assert.equal(postRes2.payload.studioRev, 6);

  // Corrupted update falls back to local without losing data
  const badRes = {};
  await handleStudioRoute({
    method: 'POST',
    pathname: '/api/studio/sync/update',
    request: {
      body: {
        updateBase64: Buffer.from(new Uint8Array([255, 255, 255])).toString('base64'),
        commandId: 'sync-route-bad-1',
        localApplied: { key: 'notes', value: 'fallback-kept' },
      },
    },
    response: badRes,
    ctx,
  });
  assert.equal(badRes.status, 200);
  assert.equal(badRes.payload.ok, false);
  assert.equal(badRes.payload.code, 'SYNC_UPDATE_INVALID');
  assert.equal(badRes.payload.fallbackLocal, true);
  assert.equal(badRes.payload.degraded, true);
  assert.equal(ctx.getKv('unified_studio_state').notes, 'fallback-kept');
});
