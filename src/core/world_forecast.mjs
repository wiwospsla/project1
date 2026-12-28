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
  const {sim:baseline,frames:control}=stepWorldSim(sim,ticks,{trace:true});
  const {sim:projected,frames}=stepWorldSim(candidate,ticks,{trace:true});
  const index=new Map(control.map(f=>[`${f.tick}:${f.id}`,f]));
  const first=new Map();
  for(const frame of frames){
    const old=index.get(`${frame.tick}:${frame.id}`);
    if(!old || first.has(frame.id) || (old.after===frame.after && old.before===frame.before))continue;
    const edges=new Map();
    for(const [sign,items] of [[-1,old.inputs],[1,frame.inputs]])for(const item of items){
      const key=JSON.stringify([item.edge,item.from,item.kind]);
      const value=(edges.get(key)?.value||0)+sign*item.value;
      edges.set(key,{...item,value});
    }
    const causes=[...edges.values()].filter(e=>e.value).map(e=>({...e,
      label:projected.nodes.find(n=>n.id===e.from)?.label || e.from}));
    first.set(frame.id,{tick:frame.tick,offset:frame.tick-sim.tick,prior:frame.before-old.before,
      natural:frame.natural-old.natural,limit:frame.limit-old.limit,delta:frame.after-old.after,causes});
  }
  const prior=new Map(baseline.nodes.map(n=>[n.id,n]));
  const differences=[];
  for(const node of projected.nodes){
    const old=prior.get(node.id);
    const trace=first.get(node.id);
    if(old && old.pressure===node.pressure && !trace)continue;
    const incoming=projected.edges.filter(e=>e.to===node.id).map(e=>({from:e.from,kind:e.kind}));
    differences.push({id:node.id,label:node.label,before:old?.pressure??null,after:node.pressure,incoming,trace,
      converged:Boolean(old && old.pressure===node.pressure)});
  }
  return {ok:true,start:sim.tick,end:projected.tick,inputs,differences,projected};
}
