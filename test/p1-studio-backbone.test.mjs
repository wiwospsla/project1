import test from 'node:test';
import assert from 'node:assert/strict';
import {createEmptyStudioState,buildStudioSnapshot} from '../src/core/unified_studio_store.mjs';
import {
  createStudioBackboneRegistry,resolveStudioSubject,planStudioGamelet,
  applyStudioBackbone,projectStudioBackbone,
} from '../src/core/studio_backbone_adapter.mjs';
test('a missing selected subject cannot become an unrelated first actor',()=>{
  const state=createEmptyStudioState();
  state.activeActorId='missing';
  const {subject}=buildStudioSnapshot(state).backbone;
  assert.equal(subject.ok,false);
  assert.equal(subject.code,'SUBJECT_MISSING');
  assert.equal(subject.value,undefined);
});
test('studio subject resolve uses stable identity and viewer scope',()=>{
  const s=createEmptyStudioState();
  const x=resolveStudioSubject(s,{actorId:'oc_1'});
  assert.equal(x.ok,true);assert.equal(x.value.id,'oc_1');assert.equal(x.version,0);
  assert.equal(resolveStudioSubject(s,{actorId:'missing'}).code,'SUBJECT_MISSING');
  assert.equal(resolveStudioSubject(s,{actorId:'oc_1',observer:'unknown'}).code,'NOT_VISIBLE');
});
test('backbone projection is read-only and deterministic',()=>{
  const s={...createEmptyStudioState(),studioRev:4};const before=structuredClone(s);
  const a=projectStudioBackbone(s);const b=projectStudioBackbone(s);
  assert.equal(a.readOnly,true);assert.deepEqual(a,b);assert.deepEqual(s,before);
  const snap=buildStudioSnapshot(s);assert.deepEqual(snap.backbone,a);assert.deepEqual(s,before);
  assert.equal(snap.backbone.subject.value.id,s.activeActorId);assert.equal(snap.backbone.gamelet.ok,true);
});
test('snapshot retains clear provider failure without mutating state',()=>{
  const s={...createEmptyStudioState(),studioRev:7};const before=structuredClone(s);
  const x=projectStudioBackbone(s,{observer:'unlisted'});
  assert.equal(x.subject.code,'NOT_VISIBLE');assert.equal(x.gamelet.code,'NOT_VISIBLE');
  assert.deepEqual(s,before);
});
test('studio gamelet plan is isolated and apply produces one receipt',()=>{
  const s={...createEmptyStudioState(),projectId:'p',studioRev:4,activeGamelet:{instanceId:'g1'}};
  const p=planStudioGamelet(s,{move:'hold'},{at:4,seed:'x'});
  assert.equal(p.ok,true);assert.equal(p.plan.providerId,'studio.gamelet');
  const a=applyStudioBackbone({state:s,plan:p.plan,commandId:'cmd-1',authorization:{actorId:'player'}});
  assert.equal(a.ok,true);assert.equal(a.committed,false);
  const replay=applyStudioBackbone({state:s,plan:p.plan,commandId:'cmd-1',authorization:{actorId:'player'}});
  assert.equal(replay.receipt.commandId,'cmd-1');
  assert.equal(createStudioBackboneRegistry().schema,'p1.backbone_registry.v1');
});
