// A pending obligation is bound to its original actor, institution and edge.
export function reviewDuty(sim,actorId,prior) {
  if(!prior || !Array.isArray(sim?.nodes) || !Array.isArray(sim?.edges) || sim.partial)return 'unknown';
  if(!actorId || actorId!==prior.actorId)return 'identity';
  const people=sim.nodes.filter(n=>n.id===actorId && n.kind==='actor');
  const issuers=sim.nodes.filter(n=>n.id===prior.institution && n.kind==='institution');
  const links=sim.edges.filter(e=>e.id===prior.edge);
  if(!people.length || !issuers.length || !links.length)return 'unknown';
  if(people.length!==1 || issuers.length!==1 || links.length!==1)return 'ambiguous';
  const link=links[0];
  if(link.active===false || link.kind!=='governs' || link.from!==prior.institution || link.to!==actorId)return 'withdrawn';
  if(people[0].active===false || issuers[0].active===false)return 'inactive';
  const rule=resolveNorm(sim,prior.institution,prior.action);
  if(rule.status==='forbid')return 'withdrawn';
  if(rule.status==='unknown')return 'unknown';
  if(rule.status==='permit')return 'withdrawn';
  return resolveDuty(sim,actorId,prior.action)?.edge===prior.edge?'valid':'ambiguous';
}

// Resolve only explicit, local rules. Missing evidence confers no authority.
export function resolveDuty(sim,actorId,action) {
  if(!actorId || sim?.partial || !Array.isArray(sim?.nodes) || !Array.isArray(sim?.edges)) return null;
  const matches=sim.nodes.filter(n=>n.id===actorId);
  if(matches.length!==1 || matches[0].kind!=='actor' || matches[0].active===false)return null;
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
