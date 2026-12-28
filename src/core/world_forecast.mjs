import {injectTextIntoSim,stepWorldSim} from './world_sim_plus.mjs';

// Compare two executions of the actual world rules. No mutation, model calls or preset-specific branches.
export function forecastWorld(sim,interventions=[],ticks=1){
  if(!Number.isInteger(ticks)||ticks<1||ticks>20)return {ok:false,code:'INVALID_HORIZON'};
  let candidate=sim;
  const inputs=[];
  for(const text of interventions){
    const result=injectTextIntoSim(candidate,text);
    if(!result.ok)return {ok:false,code:result.code};
    candidate=result.sim;
    inputs.push({id:result.node.id,label:result.node.label,targets:result.patch.edges.map(e=>e.to)});
  }
  const baseline=stepWorldSim(sim,ticks).sim;
  const projected=stepWorldSim(candidate,ticks).sim;
  const prior=new Map(baseline.nodes.map(n=>[n.id,n]));
  const differences=[];
  for(const node of projected.nodes){
    const old=prior.get(node.id);
    if(old && old.pressure===node.pressure)continue;
    const incoming=projected.edges.filter(e=>e.to===node.id).map(e=>({from:e.from,kind:e.kind}));
    differences.push({id:node.id,label:node.label,before:old?.pressure??null,after:node.pressure,incoming});
  }
  return {ok:true,start:sim.tick,end:projected.tick,inputs,differences,projected};
}
