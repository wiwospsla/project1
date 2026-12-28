// Resolve only explicit, local rules. Missing evidence confers no authority.
export function resolveDuty(sim,actorId,action) {
  if (!actorId || !sim?.nodes?.some(n=>n.kind==='actor' && n.active!==false && n.id===actorId)) return null;
  const sources=[];
  for(const edge of sim.edges || []){
    if(edge.kind!=='governs' || edge.to!==actorId || edge.active===false) continue;
    const rule=resolveNorm(sim,edge.from,action);
    if(!rule.ok)continue;
    if(['conflict','forbid'].includes(rule.status))return null;
    if(rule.status==='obliged')sources.push({institution:edge.from,label:rule.label,edge:edge.id,actorId,action});
  }
  return sources.length===1?sources[0]:null;
}

export function resolveNorm(sim,subjectId,action) {
  const node=sim.nodes.find(n=>n.active!==false && n.id===subjectId && n.kind==='institution');
  if(!node)return {ok:false,code:'UNKNOWN_INSTITUTION'};
  if(typeof action!=='string'||!action.trim()||action.length>120)return {ok:false,code:'INVALID_ACTION'};
  const evidence=[];
  for(const raw of node.deontic || []){
    const parts=/^(obliged|forbid|permit):(.+)$/.exec(raw);
    if(parts && parts[2].trim()===action.trim())evidence.push({source:node.id,kind:parts[1],raw});
  }
  const rules=new Set(evidence.map(e=>e.kind));
  const status=rules.has('forbid')?(rules.size>1?'conflict':'forbid'):
    rules.has('obliged')?'obliged':rules.has('permit')?'permit':'unknown';
  const options={conflict:['复核冲突条款'],forbid:['查找替代办法'],obliged:['核对履行条件','报告履行障碍'],
    permit:['核对执行条件','放弃行动'],unknown:['查询授权依据']};
  return {ok:true,subjectId,label:node.label,action:action.trim(),status,evidence,options:options[status]};
}
