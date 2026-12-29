import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction} from '../src/core/life.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

test('leaving an invitation unanswered preserves the offer without changing daily actions or gains',()=>{
  const advance=s=>lifeAction(s,{op:'step'}).state;
  const base=lifeWorld(createEmptyStudioState(),createRpWorldState());
  const shared=lifeAction(base,{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:'仅留在手记'}).state;
  let pending=advance(shared),control=structuredClone(pending);
  const offer=pending.actors.venti.life.invitation;
  assert.equal(offer.status,'open');
  assert.ok(!JSON.stringify(offer).includes('仅留在手记'));
  delete control.actors.venti.life.invitation;
  for(let i=0;i<12;i++){
    pending=advance(pending);control=advance(control);
    const a=pending.actors.venti,b=control.actors.venti;
    assert.deepEqual(a.life.invitation,offer);
    assert.deepEqual(a.relations,b.relations);
    assert.deepEqual(a.dynamics,b.dynamics);
    assert.equal(a.life.practice,b.life.practice);
    assert.equal(a.life.activity,b.life.activity);
  }
});
