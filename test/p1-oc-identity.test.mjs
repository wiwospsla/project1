import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultOcGraph, applyOcGraphEdit } from '../src/core/oc_mind_engine.mjs';
import { buildCanonicalActorProjection } from '../src/core/canonical_projection.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { createStoryProcessState } from '../src/core/story_process.mjs';
import { compileStudioSteeringForRp, syncRpTurnIntoStudio } from '../src/core/studio_rp_bridge.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { recordHistoryStep, stepUndo } from '../src/core/sharded_history.mjs';

const project = (s, graph) => buildCanonicalActorProjection({ studioActors: s.actors, ocGraph: graph,
  storyProcess: createStoryProcessState('windblume') }).actors;
const add = (s,id,name) => applyStudioAction(s,{op:'create_actor',id,name}).state;

test('renaming the linked OC keeps the original owner through a studio undo', () => {
  const a = applyStudioAction(createEmptyStudioState(), {op:'load_starter_windblume'}).state;
  const b = add(add(a,'similar','琴手'),'duplicate','琴');
  const graph = createDefaultOcGraph('windblume');
  const renamed = applyOcGraphEdit(graph,{op:'update_node', nodeId:'jean', label:'团长', beliefs:{knows:['旧档案']}}).graph;
  for (const g of [graph,renamed]) {
    const rows = project(b,g);
    assert.deepEqual(rows.filter(r=>r.linkedOcId==='jean').map(r=>r.actorId), ['oc_jean']);
    for (const row of rows.filter(r=>['duplicate','similar'].includes(r.actorId))) {
      assert.equal(row.ocTexts,null);
      assert.equal(row.storyBdi,null);
    }
  }
  const restored = stepUndo(recordHistoryStep(null,a,b).history,b).state;
  assert.deepEqual(project(restored,renamed).find(r=>r.actorId==='oc_jean').ocTexts.beliefs.knows,['旧档案']);
});

test('same-name cards cannot borrow a private graph or a role during an RP turn', () => {
  const newcomer = add(createEmptyStudioState(), undefined, '琴');
  const originalRole = createRpWorldState({ companion: '琴', scene: 'sc_1' });
  assert.equal(compileStudioSteeringForRp(newcomer, { rpState: originalRole }), '');
  assert.equal(project(newcomer, createDefaultOcGraph('windblume')).at(-1).storyBdi, null);
  const first = add(createEmptyStudioState(), 'one', '琴');
  assert.equal(project(first, createDefaultOcGraph('windblume')).find(r => r.actorId === 'one').linkedOcId, null);
  const s = add(first, 'two', '琴');
  const graph = createDefaultOcGraph('windblume');
  assert.ok(project(s,graph).every(r=>!r.linkedOcId));
  const rpState = createRpWorldState({ companion:'琴',scene:'sc_1' });
  assert.equal(compileStudioSteeringForRp(s,{rpState}),'');
  const bound = add(s,'jean','改名后');
  const original = structuredClone(bound);
  const result = syncRpTurnIntoStudio(bound,{rpState,playerAction:'追问真相'}).state;
  assert.notDeepEqual(result.actors.jean,original.actors.jean);
  assert.deepEqual(result.actors.one,original.actors.one);
  assert.deepEqual(result.actors.two,original.actors.two);
});
